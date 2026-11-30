/**
 * CloudAdapter ping / liveness / reconnect-timer helpers.
 * Installed onto CloudAdapter.prototype from cloud-adapter.ts.
 */
import {
    CLOUD_KEEPALIVE_PING,
    CLOUD_LIVENESS_STALE_MS,
    CLOUD_PING_INTERVAL_MS
} from './cloud-adapter-support';
import {
    reconnectAfterTimeout,
    type CloudAdapterTimeoutHost
} from './cloud-adapter-timeouts';
import { Logger } from './logger';

const console = new Logger('CloudAdapter');

export interface CloudAdapterLivenessHost extends CloudAdapterTimeoutHost {
    _livenessTimer: ReturnType<typeof setInterval> | null;
    _reconnectTimer: ReturnType<typeof setTimeout> | null;
    _livenessTimeoutCount: number;
    _startLiveness(): void;
    _sendPing(): void;
    _checkLiveness(): void;
}

export const cloudAdapterLivenessMethods = {
    _startLiveness(this: CloudAdapterLivenessHost): void {
        this._stopLiveness();
        if (this._destroyed || !this._ws) {
            return;
        }
        this._livenessTimer = setInterval(() => {
            this._checkLiveness();
            if (!this._destroyed && this._ws) {
                this._sendPing();
            }
        }, CLOUD_PING_INTERVAL_MS);
    },

    _stopLiveness(this: CloudAdapterLivenessHost): void {
        if (this._livenessTimer !== null) {
            clearInterval(this._livenessTimer);
            this._livenessTimer = null;
        }
    },

    _sendPing(this: CloudAdapterLivenessHost): void {
        const ws = this._ws;
        const openReadyState =
            typeof WebSocket !== 'undefined' &&
            typeof WebSocket.OPEN === 'number'
                ? WebSocket.OPEN
                : 1;
        if (!ws || ws.readyState !== openReadyState) {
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

    _checkLiveness(this: CloudAdapterLivenessHost): void {
        if (this._destroyed || !this._ws || !this._lastInboundMessageAt) {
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
    },

    _clearReconnectTimer(this: CloudAdapterLivenessHost): void {
        if (this._reconnectTimer !== null) {
            clearTimeout(this._reconnectTimer);
            this._reconnectTimer = null;
        }
    }
};
