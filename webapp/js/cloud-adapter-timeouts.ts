/**
 * CloudAdapter auth / initial-sync / outbound-ACK timeout arms and handlers.
 */
import {
    AUTHENTICATION_MAX_WAIT_MS,
    AUTHENTICATION_TIMEOUT_MS,
    CLIENT_RECONNECT_CLOSE_CODE,
    CLOUD_KEEPALIVE_PING,
    CLOUD_LIVENESS_LATE_TICK_MS,
    CLOUD_LIVENESS_RECHECK_MS,
    CLOUD_LIVENESS_STALE_MS,
    CLOUD_PING_INTERVAL_MS,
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
    _livenessTimer: ReturnType<typeof setInterval> | null;
    _livenessRecheckTimer: ReturnType<typeof setTimeout> | null;
    _livenessTimeoutCount: number;
    _startLiveness(): void;
    _stopLiveness(): void;
    _recheckLivenessAfterFreeze(askedAt: number): void;
    _sendPing(): void;
    _checkLiveness(): void;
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
    _teardownSocketForReconnect(options: {
        reason: string;
        ws?: WebSocket;
        status?: { status: CloudConnectionStatus; detail: string };
    }): void;
    _reconnectAfterTimeout(options: {
        reason: string;
        detail: string;
        ws?: WebSocket;
    }): void;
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

function isInitialSyncStillPending(adapter: CloudAdapterTimeoutHost): boolean {
    if (
        adapter._isStopped() ||
        adapter.status !== 'syncing' ||
        !isWebSocketOpen(adapter._ws)
    ) {
        return false;
    }

    const sync = adapter._initialSyncState;
    return !(sync.kind === 'synced' && sync.serverStateApplied);
}

function armTwoStageTimeout(options: {
    label: string;
    startedAt: number;
    delayMs: number;
    maxWaitMs: number;
    clearTimerSlot: (timer: ReturnType<typeof setTimeout>) => void;
    storeTimer: (timer: ReturnType<typeof setTimeout>) => boolean;
    isStillPending: () => boolean;
    onTimeout: () => void;
}): void {
    const arm = (delayMs: number): void => {
        const timer = setTimeout(() => {
            options.clearTimerSlot(timer);
            if (!options.isStillPending()) {
                return;
            }
            const ageMs = Date.now() - options.startedAt;
            if (ageMs < options.maxWaitMs) {
                console.warn(
                    `CloudAdapter: ${options.label} still pending after ${ageMs}ms; waiting before reconnect`
                );
                arm(options.maxWaitMs - ageMs);
                return;
            }
            options.onTimeout();
        }, delayMs);
        if (!options.storeTimer(timer)) {
            clearTimeout(timer);
        }
    };
    arm(options.delayMs);
}

export function teardownSocketForReconnect(
    adapter: CloudAdapterTimeoutHost,
    options: {
        reason: string;
        ws?: WebSocket;
        status?: { status: CloudConnectionStatus; detail: string };
    }
): void {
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
    _teardownSocketForReconnect(
        this: CloudAdapterTimeoutHost,
        options: {
            reason: string;
            ws?: WebSocket;
            status?: { status: CloudConnectionStatus; detail: string };
        }
    ): void {
        teardownSocketForReconnect(this, options);
    },

    _reconnectAfterTimeout(
        this: CloudAdapterTimeoutHost,
        options: {
            reason: string;
            detail: string;
            ws?: WebSocket;
        }
    ): void {
        reconnectAfterTimeout(this, options);
    },

    _armInitialSyncTimeout(
        this: CloudAdapterTimeoutHost,
        startedAt = Date.now(),
        delayOverrideMs = INITIAL_SYNC_TIMEOUT_MS
    ): void {
        this._clearInitialSyncTimeout();
        armTwoStageTimeout({
            label: 'initial sync',
            startedAt,
            delayMs: delayOverrideMs,
            maxWaitMs: INITIAL_SYNC_MAX_WAIT_MS,
            clearTimerSlot: (timer) => {
                const state = this._initialSyncState;
                if (
                    (state.kind === 'awaiting-pages' ||
                        state.kind === 'receiving-page') &&
                    state.timer === timer
                ) {
                    state.timer = null;
                }
            },
            storeTimer: (timer) => {
                const state = this._initialSyncState;
                if (
                    state.kind === 'awaiting-pages' ||
                    state.kind === 'receiving-page'
                ) {
                    state.timer = timer;
                    return true;
                }
                if (state.kind === 'idle') {
                    this._transitionInitialSync({
                        kind: 'awaiting-pages',
                        timer,
                        serverStateApplied: false
                    });
                    return true;
                }
                return false;
            },
            isStillPending: () => isInitialSyncStillPending(this),
            onTimeout: () => this._handleInitialSyncTimeout()
        });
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
            this._isStopped() ||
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
        armTwoStageTimeout({
            label: 'authentication',
            startedAt,
            delayMs: delayOverrideMs,
            maxWaitMs: AUTHENTICATION_MAX_WAIT_MS,
            clearTimerSlot: (timer) => {
                if (authState.authTimer === timer) {
                    authState.authTimer = null;
                }
            },
            storeTimer: (timer) => {
                if (this._lifecycleState !== authState) {
                    return false;
                }
                authState.authTimer = timer;
                return true;
            },
            isStillPending: () =>
                !this._isStopped() &&
                this._ws === ws &&
                this.status === 'authenticating',
            onTimeout: () =>
                reconnectAfterTimeout(this, {
                    reason: 'auth-timeout',
                    detail: 'Cloud room authentication timed out',
                    ws
                })
        });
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
    },

    _startLiveness(this: CloudAdapterTimeoutHost): void {
        this._stopLiveness();
        if (this._isStopped() || !this._ws) {
            return;
        }
        let lastTickAt = Date.now();
        this._livenessTimer = setInterval(() => {
            if (this._isStopped()) {
                this._stopLiveness();
                return;
            }
            const now = Date.now();
            const isLate = now - lastTickAt > CLOUD_LIVENESS_LATE_TICK_MS;
            lastTickAt = now;
            if (isLate) {
                this._recheckLivenessAfterFreeze(now);
                return;
            }
            this._checkLiveness();
            if (!this._isStopped() && this._ws) {
                this._sendPing();
            }
        }, CLOUD_PING_INTERVAL_MS);
    },

    _stopLiveness(this: CloudAdapterTimeoutHost): void {
        if (this._livenessTimer !== null) {
            clearInterval(this._livenessTimer);
            this._livenessTimer = null;
        }
        if (this._livenessRecheckTimer !== null) {
            clearTimeout(this._livenessRecheckTimer);
            this._livenessRecheckTimer = null;
        }
    },

    /**
     * The page was blocked (a large font being built) or its timers were held
     * back, so silence says nothing about the connection: messages may be
     * waiting, and no ping went out. Ask the room now and judge by its answer.
     */
    _recheckLivenessAfterFreeze(
        this: CloudAdapterTimeoutHost,
        askedAt: number
    ): void {
        if (this._livenessRecheckTimer !== null) return;
        this._sendPing();
        this._livenessRecheckTimer = setTimeout(() => {
            // The page may have been blocked again: let an answer that is
            // already waiting be read first.
            this._livenessRecheckTimer = setTimeout(() => {
                this._livenessRecheckTimer = null;
                if (this._lastInboundMessageAt < askedAt) this._checkLiveness();
            }, 250);
        }, CLOUD_LIVENESS_RECHECK_MS);
    },

    _sendPing(this: CloudAdapterTimeoutHost): void {
        const ws = this._ws;
        if (!ws || !isWebSocketOpen(ws)) {
            return;
        }
        try {
            // Exactly this text: the room answers it without waking, and
            // any other payload wakes the room for every ping.
            ws.send(CLOUD_KEEPALIVE_PING);
        } catch (error) {
            console.warn('CloudAdapter: ping failed', error);
        }
    },

    _checkLiveness(this: CloudAdapterTimeoutHost): void {
        if (this._isStopped() || !this._ws || !this._lastInboundMessageAt) {
            return;
        }
        const inboundAgeMs = Date.now() - this._lastInboundMessageAt;
        if (inboundAgeMs < CLOUD_LIVENESS_STALE_MS) {
            return;
        }
        this._livenessTimeoutCount += 1;
        console.warn(
            `CloudAdapter: liveness timeout after ${inboundAgeMs}ms without inbound traffic`
        );
        reconnectAfterTimeout(this, {
            reason: 'liveness-timeout',
            detail: 'Cloud connection timed out'
        });
    }
};
