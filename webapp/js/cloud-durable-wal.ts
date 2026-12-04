import type { CollaborationMessageEnvelope } from './collaboration-message';
import { Logger } from './logger';

const console = new Logger('CloudDurableWal');

const DB_NAME = 'counterpunch-cloud-outbox';
const STORE = 'pending-transactions';
/** Schema without prepared/generation quarantine; one connection per WAL. */
const DB_VERSION = 4;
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
    lastError?: string;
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

export function recordKey(
    record: Pick<
        CloudWalRecord,
        'assetId' | 'documentId' | 'clientTransactionId'
    >
): string {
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
        lastError: record.lastError
    };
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
    private _records = new Map<string, CloudWalRecord>();
    /** Lazily built set of pending clientTransactionIds; nulled on any `_records` mutation. */
    private _pendingTxIds: Set<string> | null = null;
    /** Lazily built pending counts (total + per documentId); nulled alongside `_pendingTxIds`. */
    private _pendingSummary: {
        total: number;
        byDoc: Map<string, number>;
    } | null = null;
    private _dbState: WalDbState = { kind: 'closed', generation: 0 };
    private _changeListeners = new Set<() => void>();
    /** Keys of rows held only in memory because IndexedDB refused them. */
    private _unpersisted = new Set<string>();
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
     * Bounded ring-set of keys already durably acknowledged in this WAL
     * instance. Prevents a late `append()` (e.g. from `PatchSyncEngine`'s
     * global `_cloudEmitPersistChain` after an HTTP/WS ack) from resurrecting
     * an already-acknowledged row.
     */
    private _ackedKeys = new Set<string>();
    private _recoverPromise: Promise<boolean> | null = null;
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

    /** Compatibility projections over `_dbState` for existing unit tests. */
    private get _db(): IDBDatabase | null {
        return this._dbState.kind === 'open' ? this._dbState.db : null;
    }

    private set _db(db: IDBDatabase | null) {
        if (db === null) {
            this._dbState = {
                kind: 'closed',
                generation: this._dbState.generation
            };
            return;
        }
        this._dbState = {
            kind: 'open',
            generation: this._dbState.generation,
            db
        };
    }

    private get _openPromise(): Promise<IDBDatabase> | null {
        return this._dbState.kind === 'opening' ? this._dbState.promise : null;
    }

    private set _openPromise(promise: Promise<IDBDatabase> | null) {
        if (promise === null) {
            if (this._dbState.kind === 'opening') {
                this._dbState = {
                    kind: 'closed',
                    generation: this._dbState.generation
                };
            }
            return;
        }
        this._dbState = {
            kind: 'opening',
            generation: this._dbState.generation,
            promise,
            allowWhenClosed: false
        };
    }

    private get _openGeneration(): number {
        return this._dbState.generation;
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

    private get _closed(): boolean {
        return this._lifecycle.kind === 'closed';
    }

    private get _loaded(): boolean {
        return this._lifecycle.loaded;
    }

    private set _loaded(loaded: boolean) {
        if (this._lifecycle.kind === 'closed') {
            return;
        }
        this._lifecycle.loaded = loaded;
    }

    private get _health(): CloudWalHealth {
        return this._lifecycle.kind === 'closed'
            ? 'unavailable'
            : this._lifecycle.kind;
    }

    private set _health(health: CloudWalHealth) {
        const prev = this._lifecycle;
        if (prev.kind === 'closed' || prev.kind === health) {
            return;
        }
        if (health === 'unavailable') {
            this._transitionLifecycle({
                kind: 'unavailable',
                loaded: prev.loaded,
                recoveryTimer: null,
                recoveryAttempts: 0
            });
        } else if (health === 'ready') {
            this._transitionLifecycle({
                kind: 'ready',
                loaded: prev.loaded
            });
        } else {
            this._transitionLifecycle({
                kind: 'initializing',
                loaded: prev.loaded
            });
        }
    }

    private get _recoveryTimer(): ReturnType<typeof setTimeout> | null {
        return this._lifecycle.kind === 'unavailable'
            ? this._lifecycle.recoveryTimer
            : null;
    }

    private set _recoveryTimer(timer: ReturnType<typeof setTimeout> | null) {
        const prev = this._lifecycle;
        if (prev.kind === 'closed') {
            if (timer !== null) {
                clearTimeout(timer);
            }
            return;
        }
        if (prev.kind === 'unavailable') {
            prev.recoveryTimer = timer;
            return;
        }
        if (timer !== null) {
            this._transitionLifecycle({
                kind: 'unavailable',
                loaded: prev.loaded,
                recoveryTimer: timer,
                recoveryAttempts: 0
            });
        }
    }

    private get _recoveryAttempts(): number {
        return this._lifecycle.kind === 'unavailable'
            ? this._lifecycle.recoveryAttempts
            : 0;
    }

    private set _recoveryAttempts(attempts: number) {
        if (this._lifecycle.kind === 'unavailable') {
            this._lifecycle.recoveryAttempts = attempts;
        }
    }

    private _ensurePeerChannel(): void {
        if (
            this._closed ||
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
                    const deletedRecord = this._records.delete(key);
                    const deletedPending = this._pendingDeletes.delete(key);
                    if (deletedRecord || deletedPending) {
                        this._unpersisted.delete(key);
                        this._heldStaged.delete(key);
                        changed = true;
                    }
                }
                if (changed) {
                    this._invalidatePendingCaches();
                    if (
                        this._unpersisted.size === 0 &&
                        this._pendingDeletes.size === 0 &&
                        this._health === 'unavailable'
                    ) {
                        this._markPersisted();
                    }
                    this._emitChange();
                }
            };
        } catch {
            this._peerChannel = null;
        }
    }

    private _announceDropped(keys: string[]): void {
        if (this._closed || !keys.length) {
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
        return this._health;
    }

    /** True once a load succeeded; appends after that never lose a row. */
    get isLoaded(): boolean {
        return this._loaded;
    }

    private _invalidatePendingCaches(): void {
        this._pendingTxIds = null;
        this._pendingSummary = null;
    }

    private _getPendingSummary(): {
        total: number;
        byDoc: Map<string, number>;
    } {
        if (!this._pendingSummary) {
            let total = 0;
            const byDoc = new Map<string, number>();
            for (const record of this._records.values()) {
                if (this._isPending(record)) {
                    total += 1;
                    byDoc.set(
                        record.documentId,
                        (byDoc.get(record.documentId) ?? 0) + 1
                    );
                }
            }
            this._pendingSummary = { total, byDoc };
        }
        return this._pendingSummary;
    }

    get pendingCount(): number {
        return this._getPendingSummary().total;
    }

    /** Unacked rows for one room. Adapters share this log, so a glyph row must not count as font-deps work. */
    pendingCountFor(documentId: string): number {
        return this._getPendingSummary().byDoc.get(documentId) ?? 0;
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

    private _isPending(record: CloudWalRecord): boolean {
        return (
            record.state !== 'acknowledged' && walUpdateByteLength(record) > 0
        );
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

    getRecord(
        record: Pick<
            CloudWalRecord,
            'assetId' | 'documentId' | 'clientTransactionId'
        >
    ): CloudWalRecord | undefined {
        return this._records.get(recordKey(record));
    }

    recordsFor(documentId?: string): CloudWalRecord[] {
        return [...this._records.values()]
            .filter((record) => !documentId || record.documentId === documentId)
            .sort((a, b) => a.createdAt - b.createdAt);
    }

    private _getPendingTransactionIds(): Set<string> {
        if (!this._pendingTxIds) {
            const ids = new Set<string>();
            for (const candidate of this._records.values()) {
                if (this._isPending(candidate)) {
                    ids.add(candidate.clientTransactionId);
                }
            }
            this._pendingTxIds = ids;
        }
        return this._pendingTxIds;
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
        const pendingTxIds = this._getPendingTransactionIds();
        for (const dep of dependsOn) {
            if (pendingTxIds.has(dep)) {
                return true;
            }
        }
        return false;
    }

    transactionIdsFor(documentId: string): Set<string> {
        const ids = new Set<string>();
        for (const record of this._records.values()) {
            if (record.documentId === documentId) {
                ids.add(record.clientTransactionId);
            }
        }
        return ids;
    }

    holdStaged(
        record: Pick<
            CloudWalRecord,
            'assetId' | 'documentId' | 'clientTransactionId'
        >
    ): void {
        this._heldStaged.add(recordKey(record));
    }

    releaseStaged(
        record: Pick<
            CloudWalRecord,
            'assetId' | 'documentId' | 'clientTransactionId'
        >
    ): void {
        this._heldStaged.delete(recordKey(record));
    }

    isHeldStaged(
        record: Pick<
            CloudWalRecord,
            'assetId' | 'documentId' | 'clientTransactionId'
        >
    ): boolean {
        return this._heldStaged.has(recordKey(record));
    }

    isAcknowledged(
        record: Pick<
            CloudWalRecord,
            'assetId' | 'documentId' | 'clientTransactionId'
        >
    ): boolean {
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
        for (const record of pending) {
            const key = recordKey(record);
            byKey.set(key, record);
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
                    if (depKey !== key) {
                        visit(depKey);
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
        if (this._closed && !options?.allowWhenClosed) {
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
            timer = setTimeout(() => {
                settle(() => reject(new Error('IndexedDB open timed out')));
            }, 1500);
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
                    (this._closed && !openingState.allowWhenClosed)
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
                    db.onclose = () => {
                        if (
                            this._dbState.kind === 'open' &&
                            this._dbState.db === db
                        ) {
                            this._dbState = {
                                kind: 'closed',
                                generation: this._dbState.generation
                            };
                        }
                    };
                    // A newer editor in another tab is upgrading the
                    // database; holding it open would block that tab.
                    db.onversionchange = () => {
                        db.close();
                        if (
                            this._dbState.kind === 'open' &&
                            this._dbState.db === db
                        ) {
                            this._dbState = {
                                kind: 'closed',
                                generation: this._dbState.generation
                            };
                        }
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

    async load(assetId: string): Promise<CloudWalRecord[]> {
        if (typeof indexedDB === 'undefined') {
            this._health = 'unavailable';
            return [];
        }
        if (this._closed) {
            return [];
        }
        let records: CloudWalRecord[];
        this._activeDbOps += 1;
        try {
            const db = await this._ensureDb();
            if (this._closed) {
                return [];
            }
            records = await new Promise<CloudWalRecord[]>((resolve, reject) => {
                const tx = db.transaction(STORE, 'readonly');
                const store = tx.objectStore(STORE);
                const range =
                    typeof IDBKeyRange !== 'undefined' &&
                    typeof IDBKeyRange.bound === 'function'
                        ? IDBKeyRange.bound(`${assetId}:`, `${assetId}:\uffff`)
                        : undefined;
                const request =
                    range !== undefined ? store.getAll(range) : store.getAll();
                request.onerror = () => reject(request.error);
                request.onsuccess = () => {
                    const loaded: CloudWalRecord[] = [];
                    for (const raw of request.result as Array<
                        CloudWalRecord & { key: string }
                    >) {
                        if (raw.assetId !== assetId) {
                            continue;
                        }
                        const normalized = normalizeLoadedRecord(raw);
                        if (normalized) {
                            loaded.push(normalized);
                        }
                    }
                    resolve(loaded);
                };
            });
        } catch (error) {
            if (!this._closed) {
                this._health = 'unavailable';
            }
            if (this._activeDbOps <= 1) {
                this._resetDb();
            }
            throw error;
        } finally {
            this._activeDbOps -= 1;
            if (this._closed && this._activeDbOps === 0) {
                this._resetDb();
            }
        }
        if (this._closed) {
            return [];
        }
        const existingForAsset = [...this._records.entries()].flatMap(
            ([key, record]) =>
                record.assetId === assetId && !this._ackedKeys.has(key)
                    ? [[key, record] as const]
                    : []
        );
        this._records.clear();
        this._invalidatePendingCaches();
        for (const record of records) {
            const key = recordKey(record);
            if (!this._ackedKeys.has(key)) {
                this._records.set(key, record);
            }
        }
        for (const [key, record] of existingForAsset) {
            if (!this._records.has(key) || this._unpersisted.has(key)) {
                this._records.set(key, record);
            }
        }
        for (const key of [...this._unpersisted]) {
            if (!this._records.has(key)) {
                this._unpersisted.delete(key);
            }
        }
        this._loaded = true;
        this._ensurePeerChannel();
        this._health =
            this._unpersisted.size > 0 || this._pendingDeletes.size > 0
                ? 'unavailable'
                : 'ready';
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

    private async _putRows(
        rows: Array<CloudWalRecord & { key: string }>
    ): Promise<void> {
        this._activeDbOps += 1;
        try {
            const db = await this._ensureDb({ allowWhenClosed: true });
            await new Promise<void>((resolve, reject) => {
                const tx = db.transaction(STORE, 'readwrite');
                const store = tx.objectStore(STORE);
                for (const row of rows) {
                    store.put(row);
                }
                tx.oncomplete = () => resolve();
                tx.onerror = () => reject(tx.error);
                tx.onabort = () => reject(tx.error);
            });
        } finally {
            this._activeDbOps -= 1;
            if (this._closed && this._activeDbOps === 0) {
                this._resetDb();
            }
        }
    }

    private async _putRowsWithRetry(
        rows: Array<CloudWalRecord & { key: string }>,
        maxAttempts = WRITE_ATTEMPTS
    ): Promise<void> {
        const limit = Math.max(1, maxAttempts);
        for (let attempt = 1; ; attempt += 1) {
            try {
                await this._putRows(rows);
                return;
            } catch (error) {
                if (this._activeDbOps === 0) {
                    this._resetDb();
                }
                if (
                    attempt >= limit ||
                    this._closed ||
                    isQuotaExceededError(error)
                ) {
                    throw error;
                }
                await new Promise((resolve) =>
                    setTimeout(resolve, WRITE_RETRY_DELAY_MS * attempt)
                );
            }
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

    private _markPersisted(writtenKeys?: Iterable<string>): void {
        if (writtenKeys) {
            for (const key of writtenKeys) {
                this._unpersisted.delete(key);
            }
        } else {
            this._unpersisted.clear();
        }
        if (
            this._closed ||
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

    private _scheduleRecovery(): void {
        if (
            this._closed ||
            this._recoveryTimer ||
            typeof indexedDB === 'undefined'
        ) {
            return;
        }
        if (this._lifecycle.kind !== 'unavailable') {
            this._transitionLifecycle({
                kind: 'unavailable',
                loaded: this._lifecycle.loaded,
                recoveryTimer: null,
                recoveryAttempts: 0
            });
        }
        if (this._lifecycle.kind !== 'unavailable') {
            return;
        }
        const state = this._lifecycle;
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

    private async _cleanupAckedWrittenKeys(
        writtenKeys: string[]
    ): Promise<void> {
        const acked = writtenKeys.filter((key) => this._ackedKeys.has(key));
        if (!acked.length) {
            return;
        }
        try {
            await this._deleteKeysWithRetry(acked);
            for (const key of acked) {
                this._pendingDeletes.delete(key);
            }
        } catch {
            for (const key of acked) {
                this._pendingDeletes.add(key);
            }
            this._health = 'unavailable';
            this._scheduleRecovery();
        }
    }

    /**
     * Writes rows IndexedDB refused earlier (or a probe when none are left)
     * and returns the WAL to ready on success.
     */
    async recover(): Promise<boolean> {
        if (this._closed) {
            return false;
        }
        if (this._recoverPromise) {
            return this._recoverPromise;
        }
        const run = this._recoverOnce().finally(() => {
            if (this._recoverPromise === run) {
                this._recoverPromise = null;
            }
        });
        this._recoverPromise = run;
        return run;
    }

    private async _recoverOnce(): Promise<boolean> {
        if (this._closed) {
            return false;
        }
        let writtenKeys: string[] = [];
        try {
            if (this._pendingDeletes.size) {
                const toDelete = [...this._pendingDeletes];
                await this._deleteKeysWithRetry(toDelete);
                for (const key of toDelete) {
                    this._pendingDeletes.delete(key);
                }
            }
            const rows = this._unpersistedRows();
            if (rows.length) {
                await this._putRowsWithRetry(rows);
                writtenKeys = rows.map((row) => row.key);
            } else {
                await this._probe();
            }
        } catch (error) {
            if (this._closed) {
                return false;
            }
            console.warn('CloudDurableWal: recovery write failed', error);
            this._health = 'unavailable';
            this._scheduleRecovery();
            this._emitChange();
            return false;
        }
        if (this._closed) {
            return false;
        }
        if (writtenKeys.length) {
            await this._cleanupAckedWrittenKeys(writtenKeys);
        }
        this._markPersisted(writtenKeys);
        this._emitChange();
        return this._health === 'ready';
    }

    async append(record: CloudWalRecord): Promise<void> {
        const stored = persistableRecord(record);
        if (this._ackedKeys.has(stored.key)) {
            return;
        }
        const rowsToWrite = [
            stored,
            ...this._unpersistedRows().filter((row) => row.key !== stored.key)
        ];
        try {
            // Rows refused earlier ride along, so one good write heals the log.
            await this._putRowsWithRetry(
                rowsToWrite,
                this._health === 'unavailable' ? 1 : WRITE_ATTEMPTS
            );
        } catch (error) {
            if (this._ackedKeys.has(stored.key)) {
                return;
            }
            this._records.set(stored.key, stored);
            this._invalidatePendingCaches();
            this._unpersisted.add(stored.key);
            this._health = 'unavailable';
            this._scheduleRecovery();
            if (!this._closed) {
                this._emitChange();
            }
            throw new CloudWalPersistError(error);
        }
        const writtenKeys = rowsToWrite.map((row) => row.key);
        // Any row acknowledged while the IndexedDB write was in flight (this
        // row or an earlier unpersisted row riding along) must be deleted from
        // IndexedDB so it is never replayed after a reload.
        await this._cleanupAckedWrittenKeys(writtenKeys);
        if (this._ackedKeys.has(stored.key)) {
            const prevHealth = this._health;
            this._markPersisted(
                writtenKeys.filter((key) => key !== stored.key)
            );
            if (!this._closed && this._health !== prevHealth) {
                this._emitChange();
            }
            return;
        }
        this._records.set(stored.key, stored);
        this._invalidatePendingCaches();
        this._markPersisted(writtenKeys);
        if (!this._closed) {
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

    async verifyWritable(): Promise<void> {
        if (!(await this.recover())) {
            throw new Error('Cloud write-ahead storage is unavailable');
        }
    }

    private async _deleteKeys(keys: string[]): Promise<void> {
        this._activeDbOps += 1;
        try {
            const db = await this._ensureDb({ allowWhenClosed: true });
            await new Promise<void>((resolve, reject) => {
                const tx = db.transaction(STORE, 'readwrite');
                const store = tx.objectStore(STORE);
                for (const key of keys) {
                    store.delete(key);
                }
                tx.oncomplete = () => resolve();
                tx.onerror = () => reject(tx.error);
                tx.onabort = () => reject(tx.error);
            });
        } finally {
            this._activeDbOps -= 1;
            if (this._closed && this._activeDbOps === 0) {
                this._resetDb();
            }
        }
    }

    private async _deleteKeysWithRetry(keys: string[]): Promise<void> {
        for (let attempt = 1; ; attempt += 1) {
            try {
                await this._deleteKeys(keys);
                return;
            } catch (error) {
                if (this._activeDbOps === 0) {
                    this._resetDb();
                }
                if (attempt >= 2 || this._closed) {
                    throw error;
                }
            }
        }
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
        clientTransactionIds: string[]
    ): Promise<void> {
        if (!clientTransactionIds.length) {
            return;
        }
        const keys = clientTransactionIds.map((clientTransactionId) =>
            recordKey({ assetId, documentId, clientTransactionId })
        );
        const persistedKeys = keys.filter(
            (key) =>
                !this._unpersisted.has(key) &&
                (!this._loaded ||
                    this._records.has(key) ||
                    this._pendingDeletes.has(key))
        );
        let hadLocal = false;
        for (const key of keys) {
            this._rememberAcknowledged(key);
            if (this._heldStaged.delete(key)) {
                hadLocal = true;
            }
            if (this._records.delete(key)) {
                hadLocal = true;
            }
            if (this._unpersisted.delete(key)) {
                hadLocal = true;
            }
        }
        if (hadLocal) {
            this._invalidatePendingCaches();
        }
        let deleteError: unknown = null;
        if (persistedKeys.length) {
            try {
                await this._deleteKeysWithRetry(persistedKeys);
                for (const key of persistedKeys) {
                    this._pendingDeletes.delete(key);
                }
            } catch (error) {
                deleteError = error;
                for (const key of persistedKeys) {
                    this._pendingDeletes.add(key);
                }
                this._health = 'unavailable';
                this._scheduleRecovery();
            }
        }
        if (
            !deleteError &&
            this._unpersisted.size === 0 &&
            this._pendingDeletes.size === 0 &&
            this._health === 'unavailable'
        ) {
            this._markPersisted();
        }
        if (hadLocal || persistedKeys.length) {
            this._announceDropped(keys);
            if (!this._closed) {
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
        this._changeListeners.clear();
    }
}
