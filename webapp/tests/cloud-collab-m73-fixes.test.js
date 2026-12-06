/**
 * Cycle 73 regression tests for Core Collab & WAL:
 * - CL-1 (P1): CloudAdapter.restoreLoadedWalOutbox() must not call
 *   _requeueUnackedOutboxPackets() when live outbound state is active
 *   ('sending', 'sending-parted', or 'transient-hold'), so late IDB WAL
 *   recovery never wipes live ACK tracking, aborts parted/backoff state, or
 *   duplicate-sends in-flight packets.
 * - CL-2 (P2): CloudAdapter.retireExternallyAcknowledgedTransactions() must
 *   prune parted.inFlightSeq from _outboundInFlightAcks, _transientRefusedSeqs,
 *   and _seqByTransactionId when retiring a sending-parted transaction whose
 *   leading part (#part-1/N) is in flight.
 */
const Y = require('yjs');
const { CloudAdapter } = require('../js/cloud-adapter.ts');
const { collaborationMessageKey } = require('../js/collaboration-message.ts');

function makeEnvelope(id, extra = {}) {
    return {
        source: 'test',
        messageId: id,
        transactionId: id,
        changes: [{ op: 'modify', path: 'glyphs.A' }],
        metadata: { historyAction: 'commit', historyItemId: `h-${id}` },
        ...extra
    };
}

function makeYjsUpdate(key, value) {
    const doc = new Y.Doc();
    doc.getMap('glyph').set(key, value);
    return Y.encodeStateAsUpdate(doc);
}

function makeFakeWs(readyState = 1) {
    return {
        readyState,
        send: jest.fn(),
        close: jest.fn(),
        addEventListener: jest.fn(),
        removeEventListener: jest.fn()
    };
}

function makeFakeWal(records) {
    const byId = new Map(
        records.map((record) => [record.clientTransactionId, record])
    );
    return {
        health: 'ready',
        isLoaded: true,
        pendingCount: records.length,
        pendingCountFor: () => records.length,
        recordsFor: () => [...records],
        replayableRecords: () => [...records],
        getRecord: ({ clientTransactionId }) => byId.get(clientTransactionId),
        isHeldStaged: () => false,
        isAcknowledged: () => false,
        hasPendingDependencies: () => false,
        onChange: () => () => {}
    };
}

function makeRecord(assetId, documentId, envelope, updateBytes, seq) {
    return {
        assetId,
        documentId,
        clientTransactionId: collaborationMessageKey(envelope),
        dependsOn: [],
        collaborationMessage: envelope,
        updateBytes,
        state: 'applied',
        createdAt: 1000 + seq,
        seq,
        attempts: 0
    };
}

describe('Cycle 73 Core Collab & WAL fixes (CL-1, CL-2)', () => {
    const originalWebSocket = global.WebSocket;
    let openedAdapters = [];

    beforeEach(() => {
        if (typeof global.WebSocket === 'undefined') {
            global.WebSocket = {
                CONNECTING: 0,
                OPEN: 1,
                CLOSING: 2,
                CLOSED: 3
            };
        }
        openedAdapters = [];
    });

    afterEach(() => {
        for (const adapter of openedAdapters) {
            adapter.disconnect();
        }
        openedAdapters = [];
        global.WebSocket = originalWebSocket;
        jest.useRealTimers();
    });

    function trackAdapter(adapter) {
        openedAdapters.push(adapter);
        return adapter;
    }

    test('CL-1 (sending): restoreLoadedWalOutbox preserves live in-flight ACK tracking and merges only non-in-flight WAL rows', async () => {
        const assetId = 'asset-cl1-sending';
        const documentId = 'font-core';
        const env0 = makeEnvelope('tx-old-0');
        const env1 = makeEnvelope('tx-live-1');
        const tx0 = collaborationMessageKey(env0);
        const tx1 = collaborationMessageKey(env1);
        const update0 = makeYjsUpdate('old', 1);
        const update1 = makeYjsUpdate('live', 2);

        const record0 = makeRecord(assetId, documentId, env0, update0, 1);
        const record1 = makeRecord(assetId, documentId, env1, update1, 2);
        const wal = makeFakeWal([record0, record1]);

        const adapter = trackAdapter(
            new CloudAdapter({
                assetId,
                websiteBaseUrl: 'https://example.test',
                documentId,
                wal
            })
        );
        const ws = makeFakeWs(global.WebSocket.OPEN);
        adapter._ws = ws;
        adapter._clientId = 'client-cl1';
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        const bridgeDoc = new Y.Doc();
        Y.applyUpdate(bridgeDoc, update1);
        adapter._bridge = {
            getDocumentInstance: () => bridgeDoc,
            applyRemoteUpdate: jest.fn((bytes) => {
                Y.applyUpdate(bridgeDoc, bytes);
            }),
            advanceBroadcastLogCursor: jest.fn()
        };

        // Simulate tx1 already sent and awaiting ACK on the live socket.
        const livePacket = {
            update: update1,
            collaborationMessage: env1,
            clientTransactionId: tx1,
            envelopeFitted: true
        };
        adapter._transitionOutboundQueue({
            kind: 'sending',
            inFlight: [livePacket]
        });
        adapter._outboundInFlightAcks.set(7, {
            transactionIds: [tx1],
            sentAt: Date.now()
        });
        adapter._seqByTransactionId.set(tx1, 7);

        await adapter.restoreLoadedWalOutbox();
        await Promise.resolve();

        // Original in-flight ACK tracking for seq=7 (tx1) must remain intact.
        expect(adapter._outboundInFlightAcks.get(7)).toEqual(
            expect.objectContaining({ transactionIds: [tx1] })
        );
        expect(adapter._seqByTransactionId.get(tx1)).toBe(7);

        // Only tx0 should have been sent now (not a duplicate send of tx1).
        expect(ws.send).toHaveBeenCalledTimes(1);
        expect(adapter._outboundInFlightAcks.size).toBe(2);
        const sentTxIds = [...adapter._outboundInFlightAcks.values()].flatMap(
            (entry) => entry.transactionIds
        );
        expect(sentTxIds).toEqual([tx1, tx0]);
        expect(
            adapter
                .unacknowledgedOutboundPackets()
                .map((packet) => packet.clientTransactionId)
        ).toEqual([tx1, tx0]);
    });

    test('CL-1 (sending-parted & transient-hold): restoreLoadedWalOutbox preserves active parted and backoff states without resetting live ACK tracking', async () => {
        jest.useFakeTimers();
        const assetId = 'asset-cl1-states';
        const documentId = 'glyph:g1';
        const env0 = makeEnvelope('tx-prior');
        const env1 = makeEnvelope('tx-parted');
        const tx0 = collaborationMessageKey(env0);
        const tx1 = collaborationMessageKey(env1);
        const update0 = makeYjsUpdate('prior', 1);
        const update1 = makeYjsUpdate('parted', 2);

        const record0 = makeRecord(assetId, documentId, env0, update0, 1);
        const record1 = makeRecord(assetId, documentId, env1, update1, 2);

        // Case A: sending-parted
        {
            const adapter = trackAdapter(
                new CloudAdapter({
                    assetId,
                    websiteBaseUrl: 'https://example.test',
                    documentId,
                    wal: makeFakeWal([record0, record1])
                })
            );
            const ws = makeFakeWs(global.WebSocket.OPEN);
            adapter._ws = ws;
            adapter._clientId = 'client-parted';
            adapter._transitionInitialSync({
                kind: 'synced',
                serverStateApplied: true
            });
            const bridgeDoc = new Y.Doc();
            Y.applyUpdate(bridgeDoc, update1);
            adapter._bridge = {
                getDocumentInstance: () => bridgeDoc,
                applyRemoteUpdate: jest.fn((bytes) =>
                    Y.applyUpdate(bridgeDoc, bytes)
                ),
                advanceBroadcastLogCursor: jest.fn()
            };

            const partedPacket = {
                update: update1,
                collaborationMessage: env1,
                clientTransactionId: tx1,
                envelopeFitted: true
            };
            const leadingTxId = `${tx1}#part-1/2`;
            adapter._transitionOutboundQueue({
                kind: 'sending-parted',
                parted: {
                    ws,
                    packet: partedPacket,
                    parts: [
                        {
                            update: update1,
                            clientTransactionId: leadingTxId,
                            index: 0,
                            total: 2
                        },
                        {
                            update: update1,
                            clientTransactionId: tx1,
                            index: 1,
                            total: 2
                        }
                    ],
                    baseTransactionId: tx1,
                    next: 0,
                    inFlightSeq: 11,
                    tailFullRetries: 0,
                    retryTimer: null
                }
            });
            adapter._outboundInFlightAcks.set(11, {
                transactionIds: [leadingTxId],
                sentAt: Date.now()
            });
            adapter._seqByTransactionId.set(leadingTxId, 11);

            await adapter.restoreLoadedWalOutbox();
            await Promise.resolve();

            // Must still be sending-parted with seq=11 intact and no duplicate send.
            expect(adapter._outboundQueueState.kind).toBe('sending-parted');
            expect(adapter._outboundQueueState.parted.inFlightSeq).toBe(11);
            expect(adapter._outboundInFlightAcks.get(11)).toEqual(
                expect.objectContaining({ transactionIds: [leadingTxId] })
            );
            expect(ws.send).not.toHaveBeenCalled();
            // tx0 must be queued behind the active parted send.
            expect(
                adapter._pendingOutboundPackets.map(
                    (packet) => packet.clientTransactionId
                )
            ).toEqual([tx0]);
        }

        // Case B: transient-hold
        {
            const adapter = trackAdapter(
                new CloudAdapter({
                    assetId,
                    websiteBaseUrl: 'https://example.test',
                    documentId,
                    wal: makeFakeWal([record0, record1])
                })
            );
            const ws = makeFakeWs(global.WebSocket.OPEN);
            adapter._ws = ws;
            adapter._clientId = 'client-hold';
            adapter._transitionInitialSync({
                kind: 'synced',
                serverStateApplied: true
            });
            const bridgeDoc = new Y.Doc();
            Y.applyUpdate(bridgeDoc, update1);
            adapter._bridge = {
                getDocumentInstance: () => bridgeDoc,
                applyRemoteUpdate: jest.fn((bytes) =>
                    Y.applyUpdate(bridgeDoc, bytes)
                ),
                advanceBroadcastLogCursor: jest.fn()
            };

            const holdTimer = setTimeout(() => {}, 5000);
            const heldPacket = {
                update: update1,
                collaborationMessage: env1,
                clientTransactionId: tx1,
                envelopeFitted: true
            };
            adapter._transitionOutboundQueue({
                kind: 'transient-hold',
                timer: holdTimer,
                retries: 2,
                inFlight: [heldPacket]
            });
            adapter._outboundInFlightAcks.set(12, {
                transactionIds: [tx1],
                sentAt: Date.now()
            });
            adapter._seqByTransactionId.set(tx1, 12);

            await adapter.restoreLoadedWalOutbox();
            await Promise.resolve();

            // Must preserve transient-hold state and backoff timer, not resend immediately.
            expect(adapter._outboundQueueState.kind).toBe('transient-hold');
            expect(adapter._outboundQueueState.timer).toBe(holdTimer);
            expect(adapter._outboundQueueState.retries).toBe(2);
            expect(adapter._outboundInFlightAcks.get(12)).toEqual(
                expect.objectContaining({ transactionIds: [tx1] })
            );
            expect(ws.send).not.toHaveBeenCalled();
            expect(
                adapter._pendingOutboundPackets.map(
                    (packet) => packet.clientTransactionId
                )
            ).toEqual([tx0]);
        }
    });

    test('CL-2: retireExternallyAcknowledgedTransactions prunes leading-part inFlightSeq from ACK tracking when retiring sending-parted', () => {
        jest.useFakeTimers();
        const assetId = 'asset-cl2';
        const documentId = 'glyph:g2';
        const env = makeEnvelope('tx-parted-cl2');
        const baseTxId = collaborationMessageKey(env);
        const leadingTxId = `${baseTxId}#part-1/3`;
        const update = makeYjsUpdate('parted', 99);

        const adapter = trackAdapter(
            new CloudAdapter({
                assetId,
                websiteBaseUrl: 'https://example.test',
                documentId,
                wal: makeFakeWal([])
            })
        );
        const ws = makeFakeWs(global.WebSocket.OPEN);
        adapter._ws = ws;
        adapter._clientId = 'client-cl2';
        adapter._setStatus('connected');
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });

        const partedPacket = {
            update,
            collaborationMessage: env,
            clientTransactionId: baseTxId,
            envelopeFitted: true
        };
        adapter._transitionOutboundQueue({
            kind: 'sending-parted',
            parted: {
                ws,
                packet: partedPacket,
                parts: [
                    {
                        update,
                        clientTransactionId: leadingTxId,
                        index: 0,
                        total: 3
                    },
                    {
                        update,
                        clientTransactionId: `${baseTxId}#part-2/3`,
                        index: 1,
                        total: 3
                    },
                    {
                        update,
                        clientTransactionId: baseTxId,
                        index: 2,
                        total: 3
                    }
                ],
                baseTransactionId: baseTxId,
                next: 0,
                inFlightSeq: 42,
                tailFullRetries: 0,
                retryTimer: null
            }
        });
        adapter._outboundInFlightAcks.set(42, {
            transactionIds: [leadingTxId],
            sentAt: Date.now()
        });
        adapter._transientRefusedSeqs.add(42);
        adapter._seqByTransactionId.set(leadingTxId, 42);
        adapter._armOutboundAckTimeout();
        expect(adapter._outboundAckTimer).not.toBeNull();

        adapter.retireExternallyAcknowledgedTransactions([baseTxId]);

        expect(adapter._outboundQueueState.kind).toBe('idle');
        expect(adapter._outboundInFlightAcks.has(42)).toBe(false);
        expect(adapter._outboundInFlightAcks.size).toBe(0);
        expect(adapter._transientRefusedSeqs.has(42)).toBe(false);
        expect(adapter._seqByTransactionId.has(leadingTxId)).toBe(false);
        expect(adapter._outboundAckTimer).toBeNull();
    });
});
