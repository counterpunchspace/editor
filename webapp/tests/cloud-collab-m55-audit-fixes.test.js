/**
 * Cycle 55 cloud/collab audit regression tests (CO-1, FG-1, FG-2, Gate C WAL).
 */
const { CloudAdapter } = require('../js/cloud-adapter');
const { CloudDurableWal } = require('../js/cloud-durable-wal');
const {
    cloudPluginCatchUpMethods
} = require('../js/filesystem-plugins/plugins/cloud-plugin-catch-up');

function makeEnvelope(transactionId) {
    return {
        transactionId,
        clientId: 'client-1',
        windowId: 'win-1',
        timestamp: Date.now(),
        source: 'test',
        changes: [],
        metadata: { kind: 'edit' }
    };
}

function makeOpenWs() {
    return {
        readyState: WebSocket.OPEN,
        send: jest.fn(),
        close: jest.fn()
    };
}

describe('Cycle 55 cloud/collab audit fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    test('CO-1: _activePartedOutbound restores parted packet to head of _pendingOutboundPackets when socket is replaced or closed', () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-co1',
            websiteBaseUrl: 'https://site.example.test'
        });
        const oldWs = makeOpenWs();
        const newWs = makeOpenWs();
        adapter._ws = newWs;

        const partedPacket = {
            update: new Uint8Array([1, 2, 3]),
            collaborationMessage: makeEnvelope('tx-parted'),
            clientTransactionId: 'tx-parted'
        };
        const followerPacket = {
            update: new Uint8Array([4, 5, 6]),
            collaborationMessage: makeEnvelope('tx-follower'),
            clientTransactionId: 'tx-follower'
        };

        adapter._pendingOutboundPackets = [followerPacket];
        // Prime _pendingOutboundTxIds cache before stale parted teardown.
        expect(adapter._isOutboundQueued('tx-follower')).toBe(true);
        expect(adapter._isOutboundQueued('tx-parted')).toBe(false);

        adapter._outboundQueueState = {
            kind: 'sending-parted',
            parted: {
                ws: oldWs,
                packet: partedPacket,
                parts: [
                    {
                        update: new Uint8Array([1]),
                        clientTransactionId: 'tx-parted:part:0'
                    },
                    {
                        update: new Uint8Array([2, 3]),
                        clientTransactionId: 'tx-parted'
                    }
                ],
                baseTransactionId: 'tx-parted',
                next: 0,
                inFlightSeq: 1,
                tailFullRetries: 0,
                retryTimer: null
            }
        };

        expect(adapter._activePartedOutbound()).toBeNull();
        expect(adapter.outboundQueueState.kind).toBe('idle');
        expect(
            adapter._pendingOutboundPackets.map((p) => p.clientTransactionId)
        ).toEqual(['tx-parted', 'tx-follower']);
        expect(adapter._isOutboundQueued('tx-parted')).toBe(true);
        expect(adapter._isOutboundQueued('tx-follower')).toBe(true);
    });

    test('FG-1: restoreParted on send error atomically updates _pendingOutboundTxIds so _isOutboundQueued sees restored packet', () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-fg1',
            websiteBaseUrl: 'https://site.example.test'
        });
        const ws = {
            readyState: WebSocket.OPEN,
            send: jest.fn(() => {
                throw new Error('socket send failed');
            }),
            close: jest.fn()
        };
        adapter._ws = ws;
        adapter._clientId = 'client-1';
        adapter._initialSyncState = {
            kind: 'synced',
            serverStateApplied: true
        };

        const partedPacket = {
            update: new Uint8Array([1, 2, 3]),
            collaborationMessage: makeEnvelope('tx-parted-err'),
            clientTransactionId: 'tx-parted-err'
        };
        const followerPacket = {
            update: new Uint8Array([4, 5, 6]),
            collaborationMessage: makeEnvelope('tx-follower-err'),
            clientTransactionId: 'tx-follower-err'
        };

        // Prime _pendingOutboundTxIds with only the follower packet.
        adapter._pendingOutboundPackets = [followerPacket];
        expect(adapter._isOutboundQueued('tx-follower-err')).toBe(true);
        expect(adapter._isOutboundQueued('tx-parted-err')).toBe(false);

        adapter._outboundQueueState = {
            kind: 'sending-parted',
            parted: {
                ws,
                packet: partedPacket,
                parts: [
                    {
                        update: new Uint8Array([1]),
                        clientTransactionId: 'tx-parted-err:part:0'
                    },
                    {
                        update: new Uint8Array([2, 3]),
                        clientTransactionId: 'tx-parted-err'
                    }
                ],
                baseTransactionId: 'tx-parted-err',
                next: 0,
                inFlightSeq: null,
                tailFullRetries: 0,
                retryTimer: null
            }
        };

        // Suppress reconnect teardown so we inspect the immediate restoreParted() state.
        jest.spyOn(adapter, '_abandonSocketState').mockImplementation(() => {});
        jest.spyOn(adapter, '_scheduleReconnect').mockImplementation(() => {});

        adapter._sendNextOutboundPart();

        expect(
            adapter._pendingOutboundPackets.map((p) => p.clientTransactionId)
        ).toEqual(['tx-parted-err', 'tx-follower-err']);
        expect(adapter._isOutboundQueued('tx-parted-err')).toBe(true);
    });

    test('FG-2: _scheduleGlyphCatchUpRetry ignores terminal docs without leaking catchUpGuards or arming idle timer', () => {
        jest.useFakeTimers();
        const noteGlyphCatchUpPending = jest.fn();
        const enqueueGlyphCatchUp = jest.fn();
        const host = {
            _liveSession: {},
            _activeAssetSizeBridge: {
                noteGlyphCatchUpPending
            },
            _glyphCatchUpStates: new Map([
                [
                    'glyph:g-terminal',
                    { kind: 'terminal', error: new Error('broken') }
                ]
            ]),
            _glyphCatchUpRetryTimer: null,
            _enqueueGlyphCatchUp: enqueueGlyphCatchUp
        };

        cloudPluginCatchUpMethods._scheduleGlyphCatchUpRetry.call(host, [
            'g-terminal'
        ]);

        expect(noteGlyphCatchUpPending).not.toHaveBeenCalled();
        expect(host._glyphCatchUpRetryTimer).toBeNull();

        // Mixed terminal + active: only active schedules guard and arms timer.
        cloudPluginCatchUpMethods._scheduleGlyphCatchUpRetry.call(host, [
            'g-terminal',
            'g-active'
        ]);

        expect(noteGlyphCatchUpPending).toHaveBeenCalledTimes(1);
        expect(noteGlyphCatchUpPending).toHaveBeenCalledWith(
            'glyph:g-active',
            true
        );
        expect(host._glyphCatchUpRetryTimer).not.toBeNull();

        jest.advanceTimersByTime(1500);
        expect(enqueueGlyphCatchUp).toHaveBeenCalledWith(['g-active'], {
            includeUnloaded: true
        });
    });

    test('Gate C: CloudDurableWal maintains O(1) incremental pending counters across put, replace, remove, clear, and dependencies', () => {
        const wal = new CloudDurableWal();
        const recA = {
            assetId: 'a1',
            documentId: 'glyph:g1',
            clientTransactionId: 'tx-1',
            attempts: 0,
            updateBytes: new Uint8Array([1, 2]),
            createdAt: 1,
            state: 'applied'
        };
        const recB = {
            assetId: 'a1',
            documentId: 'font-core',
            clientTransactionId: 'tx-2',
            dependsOn: ['tx-1'],
            attempts: 0,
            updateBytes: new Uint8Array([3, 4]),
            createdAt: 2,
            state: 'applied'
        };

        wal._putRecord('a1:glyph:g1:tx-1', recA);
        wal._putRecord('a1:font-core:tx-2', recB);

        expect(wal.pendingCount).toBe(2);
        expect(wal.unacknowledgedCount).toBe(2);
        expect(wal.pendingCountFor('glyph:g1')).toBe(1);
        expect(wal.pendingCountFor('font-core')).toBe(1);
        expect([...wal.pendingDocumentIds()].sort()).toEqual([
            'font-core',
            'glyph:g1'
        ]);
        expect(wal.hasPendingDependencies('font-core', 'tx-2', 'a1')).toBe(
            true
        );

        // Replacing the same key must not double-count.
        wal._putRecord('a1:glyph:g1:tx-1', { ...recA, state: 'sent' });
        expect(wal.pendingCount).toBe(2);
        expect(wal.unacknowledgedCount).toBe(2);
        expect(wal.pendingCountFor('glyph:g1')).toBe(1);

        // Removing recA decrements counters and clears tx-2's dependency.
        expect(wal._removeRecord('a1:glyph:g1:tx-1')).toBe(true);
        expect(wal._removeRecord('a1:glyph:g1:tx-1')).toBe(false);
        expect(wal.pendingCount).toBe(1);
        expect(wal.unacknowledgedCount).toBe(1);
        expect(wal.pendingCountFor('glyph:g1')).toBe(0);
        expect([...wal.pendingDocumentIds()]).toEqual(['font-core']);
        expect(wal.hasPendingDependencies('font-core', 'tx-2', 'a1')).toBe(
            false
        );

        // Clearing resets all counters.
        wal._clearRecords();
        expect(wal.pendingCount).toBe(0);
        expect(wal.unacknowledgedCount).toBe(0);
        expect(wal.pendingCountFor('font-core')).toBe(0);
        expect([...wal.pendingDocumentIds()]).toEqual([]);
    });
});
