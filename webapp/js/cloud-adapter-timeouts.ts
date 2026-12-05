/**
 * CloudAdapter auth / initial-sync / outbound-ACK timeout arms and handlers.
 */
import {
    AUTHENTICATION_MAX_WAIT_MS,
    AUTHENTICATION_TIMEOUT_MS,
    CLIENT_RECONNECT_CLOSE_CODE,
    INITIAL_SYNC_MAX_WAIT_MS,
    INITIAL_SYNC_TIMEOUT_MS,
    isWebSocketOpen,
    OUTBOUND_ACK_MAX_WAIT_MS,
    OUTBOUND_ACK_TIMEOUT_MS,
    type CloudConnectionStatus
} from './cloud-adapter-support';
import type {
    ConnectionLifecycleState,
    InitialSyncState
} from './cloud-adapter';
import { Logger } from './logger';

const console = new Logger('CloudAdapter');

export interface CloudAdapterTimeoutHost {
    status: CloudConnectionStatus;
    _lifecycleState: ConnectionLifecycleState;
    _initialSyncState: InitialSyncState;
    _isStopped(): boolean;
    _transitionInitialSync(next: InitialSyncState): void;
    _ws: WebSocket | null;
    _clientId: string | null;
    _lastInboundMessageAt: number;
    _lastReconnectReason: string | null;
    _outboundAckTimer: ReturnType<typeof setTimeout> | null;
    _outboundInFlightAcks: Map<
        number,
        { transactionIds: string[]; sentAt: number }
    >;
    _clearReconnectTimer?(): void;
    _stopLiveness(): void;
    _clearAuthenticationTimeout(): void;
    _clearInitialSyncTimeout(): void;
    _clearOutboundAckTimeout(): void;
    _setStatus(status: CloudConnectionStatus, detail?: string): void;
    _markVisibleRebaselineNeeded(): void;
    _resetBootstrapStateForReconnect(): void;
    _abandonSocketState(): void;
    _requestSocketClose(
        ws: WebSocket | null | undefined,
        code: number,
        reason: string
    ): void;
    _scheduleReconnect(): void;
    _armInitialSyncTimeout(startedAt?: number, delayOverrideMs?: number): void;
    _handleInitialSyncTimeout(): void;
    _armOutboundAckTimeout(delayOverrideMs?: number): void;
    _handleOutboundAckTimeout(seq: number): void;
    _armAuthenticationTimeout(
        ws: WebSocket,
        startedAt?: number,
        delayOverrideMs?: number
    ): void;
}

function isAdapterStopped(adapter: CloudAdapterTimeoutHost): boolean {
    return adapter._isStopped();
}

function isInitialSyncStillPending(adapter: CloudAdapterTimeoutHost): boolean {
    if (
        isAdapterStopped(adapter) ||
        adapter.status !== 'syncing' ||
        !isWebSocketOpen(adapter._ws)
    ) {
        return false;
    }

    const sync = adapter._initialSyncState;
    return !(sync.kind === 'synced' && sync.serverStateApplied);
}

export function teardownSocketForReconnect(
    adapter: CloudAdapterTimeoutHost,
    options: {
        reason: string;
        ws?: WebSocket;
        clearReconnectTimer?: boolean;
        status?: { status: CloudConnectionStatus; detail: string };
    }
): void {
    if (options.clearReconnectTimer) {
        adapter._clearReconnectTimer?.();
    }
    adapter._stopLiveness();
    adapter._clearAuthenticationTimeout();
    adapter._clearInitialSyncTimeout();
    adapter._clearOutboundAckTimeout();
    if (options.status) {
        adapter._setStatus(options.status.status, options.status.detail);
    }
    adapter._markVisibleRebaselineNeeded();
    adapter._resetBootstrapStateForReconnect();
    // Buffered live frames, half pages, and unacknowledged packets are dropped
    // and replayed in order after reconnect.
    adapter._abandonSocketState();

    const ws = options.ws ?? adapter._ws;
    if (ws) {
        if (!options.ws || adapter._ws === ws) {
            adapter._ws = null;
            adapter._clientId = null;
        }
        adapter._requestSocketClose(
            ws,
            CLIENT_RECONNECT_CLOSE_CODE,
            options.reason
        );
    }
}

export function reconnectAfterTimeout(
    adapter: CloudAdapterTimeoutHost,
    options: {
        reason: string;
        detail: string;
        ws?: WebSocket;
    }
): void {
    console.warn(`CloudAdapter: ${options.detail}`);
    adapter._lastReconnectReason = options.reason;
    teardownSocketForReconnect(adapter, {
        reason: options.reason,
        ws: options.ws,
        status: { status: 'connecting', detail: options.detail }
    });
    adapter._scheduleReconnect();
}

export const cloudAdapterTimeoutMethods = {
    _armInitialSyncTimeout(
        this: CloudAdapterTimeoutHost,
        startedAt = Date.now(),
        delayOverrideMs = INITIAL_SYNC_TIMEOUT_MS
    ): void {
        this._clearInitialSyncTimeout();
        const timer = setTimeout(() => {
            const state = this._initialSyncState;
            if (
                (state.kind === 'awaiting-pages' ||
                    state.kind === 'receiving-page') &&
                state.timer === timer
            ) {
                state.timer = null;
            }

            if (!isInitialSyncStillPending(this)) {
                return;
            }

            const syncAgeMs = Date.now() - startedAt;
            if (syncAgeMs < INITIAL_SYNC_MAX_WAIT_MS) {
                console.warn(
                    `CloudAdapter: initial sync still pending after ${syncAgeMs}ms; waiting before reconnect`
                );
                this._armInitialSyncTimeout(
                    startedAt,
                    INITIAL_SYNC_MAX_WAIT_MS - syncAgeMs
                );
                return;
            }

            this._handleInitialSyncTimeout();
        }, delayOverrideMs);
        const state = this._initialSyncState;
        if (
            state.kind === 'awaiting-pages' ||
            state.kind === 'receiving-page'
        ) {
            state.timer = timer;
        } else if (state.kind === 'idle') {
            this._transitionInitialSync({
                kind: 'awaiting-pages',
                timer,
                serverStateApplied: false
            });
        } else {
            clearTimeout(timer);
        }
    },

    _clearInitialSyncTimeout(this: CloudAdapterTimeoutHost): void {
        const state = this._initialSyncState;
        if (
            (state.kind === 'awaiting-pages' ||
                state.kind === 'receiving-page') &&
            state.timer !== null
        ) {
            clearTimeout(state.timer);
            state.timer = null;
        }
    },

    _armOutboundAckTimeout(
        this: CloudAdapterTimeoutHost,
        delayOverrideMs?: number
    ): void {
        this._clearOutboundAckTimeout();
        const oldestPendingEntry = this._outboundInFlightAcks
            .entries()
            .next().value;
        if (!oldestPendingEntry) {
            return;
        }

        const [seq, entry] = oldestPendingEntry as [
            number,
            { transactionIds: string[]; sentAt: number }
        ];
        const delayMs = Math.max(
            0,
            delayOverrideMs ??
                OUTBOUND_ACK_TIMEOUT_MS - (Date.now() - entry.sentAt)
        );
        this._outboundAckTimer = setTimeout(() => {
            this._outboundAckTimer = null;
            if (!this._outboundInFlightAcks.has(seq)) {
                this._armOutboundAckTimeout();
                return;
            }
            this._handleOutboundAckTimeout(seq);
        }, delayMs);
    },

    _clearOutboundAckTimeout(this: CloudAdapterTimeoutHost): void {
        if (this._outboundAckTimer !== null) {
            clearTimeout(this._outboundAckTimer);
            this._outboundAckTimer = null;
        }
    },

    _handleInitialSyncTimeout(this: CloudAdapterTimeoutHost): void {
        if (!isInitialSyncStillPending(this)) {
            return;
        }

        const detail =
            this._initialSyncState.kind !== 'synced'
                ? 'Cloud initial sync timed out before server response'
                : 'Cloud initial sync timed out before applying server state';
        reconnectAfterTimeout(this, {
            reason: 'sync-timeout',
            detail
        });
    },

    _handleOutboundAckTimeout(
        this: CloudAdapterTimeoutHost,
        seq: number
    ): void {
        if (
            isAdapterStopped(this) ||
            (this.status !== 'connected' && this.status !== 'syncing')
        ) {
            return;
        }
        const entry = this._outboundInFlightAcks.get(seq);
        if (!entry || typeof entry.sentAt !== 'number') {
            this._armOutboundAckTimeout();
            return;
        }
        const sentAt = entry.sentAt;

        const ackAgeMs = Date.now() - sentAt;
        const inboundActivitySeen = this._lastInboundMessageAt > sentAt;
        const inboundQuietMs = inboundActivitySeen
            ? Date.now() - this._lastInboundMessageAt
            : Number.POSITIVE_INFINITY;
        if (
            inboundActivitySeen &&
            inboundQuietMs < OUTBOUND_ACK_TIMEOUT_MS &&
            ackAgeMs < OUTBOUND_ACK_MAX_WAIT_MS
        ) {
            const nextCheckDelayMs = Math.min(
                OUTBOUND_ACK_TIMEOUT_MS - inboundQuietMs,
                OUTBOUND_ACK_MAX_WAIT_MS - ackAgeMs
            );
            this._armOutboundAckTimeout(nextCheckDelayMs);
            return;
        }

        reconnectAfterTimeout(this, {
            reason: 'ack-timeout',
            detail: 'Cloud update acknowledgement timed out'
        });
    },

    _armAuthenticationTimeout(
        this: CloudAdapterTimeoutHost,
        ws: WebSocket,
        startedAt = Date.now(),
        delayOverrideMs = AUTHENTICATION_TIMEOUT_MS
    ): void {
        this._clearAuthenticationTimeout();
        if (this._lifecycleState.kind !== 'authenticating') {
            return;
        }
        const authState = this._lifecycleState;
        authState.authStartedAt = startedAt;
        const timer = setTimeout(() => {
            if (authState.authTimer === timer) {
                authState.authTimer = null;
            }
            if (
                isAdapterStopped(this) ||
                this._ws !== ws ||
                this.status !== 'authenticating'
            ) {
                return;
            }

            const authAgeMs = Date.now() - startedAt;
            if (authAgeMs < AUTHENTICATION_MAX_WAIT_MS) {
                console.warn(
                    `CloudAdapter: authentication still pending after ${authAgeMs}ms; waiting before reconnect`
                );
                this._armAuthenticationTimeout(
                    ws,
                    startedAt,
                    AUTHENTICATION_MAX_WAIT_MS - authAgeMs
                );
                return;
            }

            reconnectAfterTimeout(this, {
                reason: 'auth-timeout',
                detail: 'Cloud room authentication timed out',
                ws
            });
        }, delayOverrideMs);
        authState.authTimer = timer;
    },

    _clearAuthenticationTimeout(this: CloudAdapterTimeoutHost): void {
        if (this._lifecycleState.kind !== 'authenticating') {
            return;
        }
        if (this._lifecycleState.authTimer !== null) {
            clearTimeout(this._lifecycleState.authTimer);
            this._lifecycleState.authTimer = null;
        }
        this._lifecycleState.authStartedAt = 0;
    }
};
