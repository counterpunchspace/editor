/**
 * Cycle 44 cloud-collab audit regression tests (FG-1/CO-1, FG-2, CO-2..CO-6).
 */
import * as Y from 'yjs';
import { CloudAdapter } from '../js/cloud-adapter';
import {
    catchUpCloudDocument,
    importCollaborationMessageHistory,
    mergeContiguousTailUpdates,
    planOutboundPartsOrThrow,
    publishCloudDocumentUpdate
} from '../js/cloud-adapter-support';
import { CloudLiveSession } from '../js/cloud-live-session';
import { CloudPlugin } from '../js/filesystem-plugins/plugins/cloud-plugin';
import { PatchSyncEngine } from '../js/patch-sync-engine';
import { collaborationMessageKey } from '../js/collaboration-message';
import { OUTBOUND_METADATA_BUDGET_BYTES } from '../js/cloud-envelope-budget';
import { MAX_YJS_PACKET_BYTES } from '../js/generated/collab-protocol-limits';

function flushMicrotasks(ticks = 8) {
    let p = Promise.resolve();
    for (let i = 0; i < ticks; i += 1) {
        p = p.then(() => undefined);
    }
    return p;
}

function makeTailFrame(logId, update) {
    const payload = new Uint8Array(12 + update.byteLength);
    const view = new DataView(payload.buffer);
    view.setUint32(0, 0, false); // chunkIndex
    view.setUint32(4, 1, false); // totalChunks
    view.setUint32(8, 0, false); // txnLen
    payload.set(update, 12);
    return { type: 2, logId, payload };
}

describe('Cycle 44 cloud-collab audit fixes', () => {
    afterEach(() => {
        delete window.__collabTrace;
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    test('FG-1 / CO-1: mergeContiguousTailUpdates merges Yjs updates and falls back for synthetic bytes; _finishFramedSyncPage merges held leading part + tail atomically', () => {
        const doc = new Y.Doc();
        const map = doc.getMap('glyph');
        const sv0 = Y.encodeStateVector(doc);
        doc.transact(() => map.set('name', 'A'));
        const part1 = Y.encodeStateAsUpdate(doc, sv0);
        const sv1 = Y.encodeStateVector(doc);
        doc.transact(() => map.set('width', 500));
        const part2 = Y.encodeStateAsUpdate(doc, sv1);
        const sv2 = Y.encodeStateVector(doc);
        doc.transact(() => map.set('exported', true));
        const part3 = Y.encodeStateAsUpdate(doc, sv2);

        // Helper merges multiple valid Yjs updates into 1 atomic update.
        const merged = mergeContiguousTailUpdates([
            new Uint8Array(0),
            part1,
            part2
        ]);
        expect(merged).toHaveLength(1);
        const verifyDoc = new Y.Doc();
        Y.applyUpdate(verifyDoc, merged[0]);
        expect(verifyDoc.getMap('glyph').get('name')).toBe('A');
        expect(verifyDoc.getMap('glyph').get('width')).toBe(500);

        // Synthetic non-Yjs bytes fall back to per-part array without throwing.
        const synthetic = [new Uint8Array([255, 254]), new Uint8Array([253])];
        expect(mergeContiguousTailUpdates(synthetic)).toEqual(synthetic);

        // WS _finishFramedSyncPage prepends held leading part + merges tail rows into ONE applyDocumentCatchUp call.
        const appliedUpdates = [];
        const bridge = {
            applyDocumentCatchUp: jest.fn((_docId, bytes) => {
                appliedUpdates.push(bytes);
                return true;
            }),
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn()
        };
        const adapter = new CloudAdapter({
            assetId: 'asset-fg1',
            websiteBaseUrl: 'https://example.test',
            documentId: 'glyph:a'
        });
        adapter._bridge = bridge;
        adapter._appliedLogId = 1;
        adapter._partedInbound.accept(
            part1,
            [
                {
                    transactionId: 'tx-big#part-1/2',
                    part: { of: 'tx-big', index: 0, total: 2 },
                    changes: []
                }
            ],
            Date.now(),
            1
        );
        adapter._partedHeldFromLogId = 1;
        adapter._transitionInitialSync({
            kind: 'receiving-page',
            timer: null,
            meta: {
                hasMore: false,
                throughLogId: 3,
                serverStateVector: new Uint8Array(0)
            },
            tailFrames: [makeTailFrame(2, part2), makeTailFrame(3, part3)],
            checkpointLogId: 0,
            serverStateApplied: false
        });

        adapter._finishFramedSyncPage(3);

        expect(bridge.applyDocumentCatchUp).toHaveBeenCalledTimes(1);
        expect(adapter._partedInbound.size).toBe(0);
        const target = new Y.Doc();
        const delivered = Array.isArray(appliedUpdates[0])
            ? appliedUpdates[0]
            : [appliedUpdates[0]];
        expect(delivered).toHaveLength(3);
        for (const part of delivered) Y.applyUpdate(target, part);
        expect(target.getMap('glyph').get('name')).toBe('A');
        expect(target.getMap('glyph').get('width')).toBe(500);
        expect(target.getMap('glyph').get('exported')).toBe(true);
        adapter.disconnect();
    });

    test('FG-2: catchUpCloudDocument passes deferGeometryIntegrityPoison and cloud-plugin-catch-up boundedly retries DrawingGeometryIntegrityError before marking terminal', async () => {
        // 1. catchUpCloudDocument passes { deferGeometryIntegrityPoison: true } as 6th arg.
        const originalFetch = global.fetch;
        const applyDocumentCatchUp = jest.fn(() => true);
        global.fetch = jest.fn(async () => ({
            ok: true,
            status: 200,
            headers: new Headers({
                'X-Catch-Up': 'state',
                'X-Checkpoint-Log-Id': '5'
            }),
            arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer
        }));
        try {
            const ok = await catchUpCloudDocument({
                bridge: {
                    applyDocumentCatchUp,
                    hasResidentGlyphDocument: () => true
                },
                token: 'tok',
                roomUrl: 'https://rooms.example.test/room/asset-fg2',
                websiteBaseUrl: 'https://example.test',
                assetId: 'asset-fg2',
                documentId: 'glyph:g1'
            });
            expect(ok).toBe(true);
            expect(applyDocumentCatchUp).toHaveBeenCalledWith(
                'glyph:g1',
                expect.any(Uint8Array),
                undefined,
                undefined,
                undefined,
                { deferGeometryIntegrityPoison: true }
            );
        } finally {
            global.fetch = originalFetch;
        }

        // 2. CloudPlugin catch-up retries DrawingGeometryIntegrityError up to MAX_CATCH_UP_RETRIES with forceBody.
        jest.useFakeTimers();
        const plugin = new CloudPlugin();
        const markDocumentBroken = jest.fn();
        const bridge = {
            hasResidentGlyphDocument: () => true,
            catalogGlyphIsInModel: () => true,
            glyphNameForId: () => 'A',
            listGlyphRevisionTokens: () => [
                { glyphId: 'g1', revision: 'rev-1' }
            ],
            noteGlyphCatchUpInFlight: jest.fn(),
            noteGlyphCatchUpPending: jest.fn(),
            markDocumentBroken
        };
        const geomErr = new Error('incomplete geometry');
        geomErr.name = 'DrawingGeometryIntegrityError';
        const session = {
            catchUpDocuments: jest.fn(async () => {
                throw geomErr;
            }),
            hasSyncedLiveDocument: () => false
        };
        plugin._liveSession = session;
        plugin._activeAssetId = 'asset-fg2';
        plugin._activeAssetSizeBridge = bridge;

        // First attempt: bounded retry (NOT terminal, NOT markDocumentBroken, forceBody set).
        plugin._enqueueGlyphCatchUp(['g1'], { includeUnloaded: true });
        await flushMicrotasks(8);
        expect(markDocumentBroken).not.toHaveBeenCalled();
        expect(plugin.getGlyphCatchUpState('glyph:g1')?.kind).not.toBe(
            'terminal'
        );
        expect(plugin.getGlyphCatchUpState('glyph:g1')).toMatchObject({
            kind: 'pending-retry',
            forceBody: true,
            attempts: 1
        });

        // Exhaust remaining attempts (7 more -> attempt 8 hits MAX_CATCH_UP_RETRIES).
        for (let i = 0; i < 7; i += 1) {
            jest.advanceTimersByTime(1500);
            await flushMicrotasks(8);
        }
        expect(plugin.getGlyphCatchUpState('glyph:g1')?.kind).toBe('terminal');
        expect(markDocumentBroken).toHaveBeenCalledWith('glyph:g1', geomErr);
        plugin.disconnectFromRoom();
    });

    test('CO-2: _openAssetInternal preserves opening state across _disconnectCurrent so concurrent openAsset deduplicates, while external disconnect resets it', async () => {
        const plugin = new CloudPlugin();
        let resolveToken;
        jest.spyOn(plugin, '_ensureCloudUser').mockResolvedValue({
            id: 'user-1'
        });
        jest.spyOn(plugin, '_ensureCloudSizePolicy').mockResolvedValue(null);
        jest.spyOn(plugin, '_fetchAssetLimits').mockResolvedValue(null);
        const tokenSpy = jest
            .spyOn(plugin, '_fetchRoomToken')
            .mockImplementation(
                () =>
                    new Promise((resolve) => {
                        resolveToken = resolve;
                    })
            );

        const p1 = plugin.openAsset('asset-co2');
        await flushMicrotasks(6);

        // Mid-open (after _disconnectCurrent inside _openAssetInternal), state must STILL be 'opening'.
        expect(plugin.openAssetState.kind).toBe('opening');
        expect(plugin.openAssetState.assetId).toBe('asset-co2');

        // Concurrent openAsset(sameAssetId) must reuse the in-flight promise without a second token fetch.
        const p2 = plugin.openAsset('asset-co2');
        expect(tokenSpy).toHaveBeenCalledTimes(1);

        // External disconnect resets openAssetState cleanly to 'idle'.
        plugin.disconnectFromRoom();
        expect(plugin.openAssetState.kind).toBe('idle');

        resolveToken({
            token: 'tok',
            roomUrl: 'https://rooms.example.test/room/asset-co2'
        });
        await Promise.all([p1, p2]);
    });

    test('CO-3: planOutboundPartsOrThrow fits leading-part envelopes while preserving CT-79 and CT-175', async () => {
        // Build a large Yjs update that forces splitting into 2+ parts.
        const doc = new Y.Doc();
        const map = doc.getMap('glyph');
        const chunk = 'x'.repeat(Math.floor(MAX_YJS_PACKET_BYTES * 0.45));
        doc.transact(() => {
            map.set('a', chunk);
            map.set('b', chunk);
            map.set('c', chunk);
        });
        const largeUpdate = Y.encodeStateAsUpdate(doc);
        expect(largeUpdate.byteLength).toBeGreaterThanOrEqual(
            MAX_YJS_PACKET_BYTES
        );

        // Build an envelope with many changes + glyphRevision near wire limit.
        const changes = Array.from({ length: 40 }, (_, i) => ({
            path: `glyphs.A.layers.L1.shapes.${i}`,
            summary: 'x'.repeat(200)
        }));
        const baseEnvelope = {
            transactionId: 'tx-co3',
            timestamp: Date.now(),
            localSequence: 1,
            source: 'local',
            glyphRevision: 'rev-co3',
            metadata: {
                historyAction: 'edit',
                historyItemId: 'item-co3'
            },
            changes
        };

        const parts = planOutboundPartsOrThrow('glyph:a', {
            update: largeUpdate,
            collaborationMessage: baseEnvelope,
            clientTransactionId: 'tx-co3',
            envelopeFitted: true
        });
        expect(parts.length).toBeGreaterThan(1);

        for (let i = 0; i < parts.length - 1; i += 1) {
            const env = parts[i].collaborationMessage;
            expect(env).toBeDefined();
            expect(parts[i].envelopeFitted).toBe(true);
            // CT-175: leading parts never advertise glyphRevision.
            expect(env.glyphRevision).toBeUndefined();
            expect(
                new TextEncoder().encode(JSON.stringify(env)).byteLength
            ).toBeLessThanOrEqual(OUTBOUND_METADATA_BUDGET_BYTES);
        }
        // Final part keeps base envelope identity (CT-79: not re-fitted when envelopeFitted is true).
        const last = parts[parts.length - 1];
        expect(last.collaborationMessage).toBe(baseEnvelope);
        expect(last.envelopeFitted).toBe(true);

        // Verify publishCloudDocumentUpdate sends fitted leading parts over HTTP.
        const originalFetch = global.fetch;
        const postedBodies = [];
        global.fetch = jest.fn(async (_url, init) => {
            const parsed = JSON.parse(init.body);
            postedBodies.push(parsed);
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    durable: true,
                    seq: parsed.seq,
                    clientTransactionId: parsed.clientTransactionId
                })
            };
        });
        try {
            const durable = await publishCloudDocumentUpdate({
                token: 'tok',
                roomUrl: 'https://rooms.example.test/room/asset-co3',
                websiteBaseUrl: 'https://example.test',
                assetId: 'asset-co3',
                documentId: 'glyph:a',
                update: largeUpdate,
                collaborationMessage: baseEnvelope,
                clientId: 'http:test:1',
                seq: 1,
                partSeqs: (count) =>
                    Array.from({ length: count }, (_, idx) => idx + 1),
                clientTransactionId: 'tx-co3',
                envelopeFitted: true
            });
            expect(durable).toBe(true);
            expect(postedBodies.length).toBe(parts.length);
            expect(
                postedBodies[0].collaborationMessages[0].glyphRevision
            ).toBeUndefined();
            expect(
                postedBodies[postedBodies.length - 1].collaborationMessages[0]
                    .glyphRevision
            ).toBe('rev-co3');
        } finally {
            global.fetch = originalFetch;
        }
    });

    test('CO-4: coalesced rerunAfter catch-up re-enqueues immediately via microtask instead of 1500ms failure timer', async () => {
        jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
        const plugin = new CloudPlugin();
        let resolveFirst;
        let callCount = 0;
        let currentRevision = 'rev-1';
        const fetchedRevisions = new Set();
        const bridge = {
            hasResidentGlyphDocument: () => true,
            catalogGlyphIsInModel: () => true,
            glyphNameForId: () => 'A',
            listGlyphRevisionTokens: () => [
                { glyphId: 'g1', revision: currentRevision }
            ],
            glyphHasCatchUpRevision: (_docId, rev) => fetchedRevisions.has(rev),
            noteGlyphRevisionFetched: (_id, rev) => {
                if (rev) fetchedRevisions.add(rev);
            },
            noteGlyphCatchUpInFlight: jest.fn(),
            noteGlyphCatchUpPending: jest.fn()
        };
        const session = {
            catchUpDocuments: jest.fn(() => {
                callCount += 1;
                if (callCount === 1) {
                    return new Promise((resolve) => {
                        resolveFirst = resolve;
                    });
                }
                fetchedRevisions.add(currentRevision);
                return Promise.resolve(['glyph:g1']);
            }),
            hasSyncedLiveDocument: () => false
        };
        plugin._liveSession = session;
        plugin._activeAssetId = 'asset-co4';
        plugin._activeAssetSizeBridge = bridge;

        // First catch-up starts.
        plugin._enqueueGlyphCatchUp(['g1'], { includeUnloaded: true });
        expect(session.catchUpDocuments).toHaveBeenCalledTimes(1);

        // While in flight, a newer revision arrives -> sets rerunAfter.
        currentRevision = 'rev-2';
        plugin._enqueueGlyphCatchUp(['g1'], { includeUnloaded: true });
        expect(plugin.getGlyphCatchUpState('glyph:g1')).toMatchObject({
            kind: 'in-flight',
            rerunAfter: true
        });

        // First catch-up finishes cleanly (bringing rev-1).
        fetchedRevisions.add('rev-1');
        resolveFirst(['glyph:g1']);
        await flushMicrotasks(10);

        // Must have re-enqueued rev-2 immediately without advancing the 1500ms retry timer!
        expect(session.catchUpDocuments).toHaveBeenCalledTimes(2);
        expect(plugin._glyphCatchUpRetryTimer).toBeNull();
        plugin.disconnectFromRoom();
    });

    test('CO-5 & CO-6: CloudAdapter InitialSyncState transitions, timer cleanup, and ws.onclose clearing _ws prevent spurious superseded-socket traces', () => {
        jest.useFakeTimers();
        window.__collabTrace = { enabled: true, entries: [] };
        const adapter = new CloudAdapter({
            assetId: 'asset-co5',
            websiteBaseUrl: 'https://example.test',
            documentId: 'font-core'
        });

        expect(adapter.initialSyncState).toEqual({ kind: 'idle' });

        // Arming initial sync timer transitions to awaiting-pages.
        adapter._armInitialSyncTimeout();
        expect(adapter.initialSyncState.kind).toBe('awaiting-pages');
        expect(adapter.initialSyncState.timer).not.toBeNull();

        // Failing document transitions to halted and cancels the timer.
        adapter._failDocument(new Error('bad frame'), 'protocol-error');
        expect(adapter.initialSyncState).toEqual({ kind: 'halted' });
        expect(adapter._currentInitialSyncTimer()).toBeNull();

        // Normal ws.onclose clears this._ws so the subsequent reconnect never logs superseded-socket.
        const adapter2 = new CloudAdapter({
            assetId: 'asset-co6',
            websiteBaseUrl: 'https://example.test',
            documentId: 'font-core'
        });
        const sockets = [];
        const OrigWS = global.WebSocket;
        global.WebSocket = class FakeWS {
            static OPEN = 1;
            static CLOSED = 3;
            constructor() {
                this.readyState = 1;
                this.close = jest.fn(() => {
                    this.readyState = 3;
                });
                sockets.push(this);
            }
        };
        try {
            void adapter2._openWebSocket(
                'tok',
                'wss://rooms.example.test/room/asset-co6'
            );
            expect(sockets).toHaveLength(1);
            sockets[0].readyState = 3;
            sockets[0].onclose({ code: 1006, reason: '', wasClean: false });
            expect(adapter2._ws).toBeNull();

            // Reconnect opens socket #2: must NOT log superseded-socket for socket #1.
            void adapter2._openWebSocket(
                'tok',
                'wss://rooms.example.test/room/asset-co6'
            );
            expect(sockets).toHaveLength(2);
            const superseded = window.__collabTrace.entries.filter(
                (entry) =>
                    entry.kind === 'socket-close-requested' &&
                    entry.detail?.reason === 'superseded-socket'
            );
            expect(superseded).toHaveLength(0);
        } finally {
            global.WebSocket = OrigWS;
            adapter.disconnect();
            adapter2.disconnect();
        }
    });

    test('CO-6: CloudLiveSession preserves priorReconnectRetries across visible-rebaseline failures', async () => {
        jest.useFakeTimers();
        const session = new CloudLiveSession({
            assetId: 'asset-co6-session',
            websiteBaseUrl: 'https://example.test',
            token: 'header.eyJyb2xlIjoiZWRpdG9yIn0.sig',
            roomUrl: 'wss://rooms.example.test/room/asset-co6-session',
            bridge: {
                onLocalUpdate: jest.fn(),
                offLocalUpdate: jest.fn()
            }
        });
        // Seed state as if reconnect barrier retry #3 is running and rebaseline fails.
        session._readyOnce = true;
        session._transportStates.set('font-core', {
            kind: 'socket',
            adapter: {
                needsVisibleRebaseline: true,
                isTransportSynced: () => true,
                disconnect: jest.fn(),
                clearVisibleRebaselineNeeded: jest.fn()
            }
        });
        jest.spyOn(session, '_waitForLiveTransportSynced').mockResolvedValue(
            undefined
        );
        jest.spyOn(session, '_catchUpLiveSubsetAndDeps').mockResolvedValue(
            undefined
        );
        jest.spyOn(session, '_replayPendingHttpWal').mockResolvedValue(
            undefined
        );
        jest.spyOn(session, 'flushPendingHttpPublishes').mockResolvedValue(
            undefined
        );
        const prevFontManager = window.fontManager;
        window.fontManager = {
            recompileEditingFont: jest
                .fn()
                .mockRejectedValue(new Error('rebaseline busy'))
        };
        try {
            const runningState = {
                kind: 'running',
                generation: 1,
                promise: Promise.resolve(),
                rerunRequested: false,
                priorRetry: { mode: 'reconnect', retries: 3 }
            };
            session._readyBarrierState = runningState;
            await session._completeSessionReadyBarrier(runningState);
            expect(session.readyBarrierState.kind).toBe('retry-scheduled');
            expect(session.readyBarrierState.mode).toBe('reconnect');
            // Must increment from 3 -> 4 (not reset/cap to 2).
            expect(session.readyBarrierState.retries).toBe(4);
        } finally {
            window.fontManager = prevFontManager;
            session.disconnect();
        }
    });

    test('Seed 47003: waiting WAL row whose txId is already in collaborationLog via importCollaborationMessageHistory applies cleanly without MetadataFreeRemoteUpdateError or duplicate log entry', () => {
        const fontJson = {
            upm: 1000,
            masters: [{ id: 'M1', name: 'Regular', location: { wght: 400 } }],
            names: { familyName: { dflt: 'Before' } },
            glyphOrder: ['a'],
            glyphs: [
                {
                    id: 'id-a',
                    name: 'a',
                    codepoints: [97],
                    layers: [
                        {
                            id: 'L1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: []
                        }
                    ]
                }
            ]
        };

        // Author window creates a real font-core Yjs update + collaboration envelope.
        const author = new PatchSyncEngine('author-win');
        author.initFromJson(JSON.parse(JSON.stringify(fontJson)));
        const baselineCore = author.encodeDocumentState('font-core');
        let capturedUpdate = null;
        let capturedEnvelope = null;
        author.onLocalUpdate((update, envelope) => {
            if (!capturedUpdate) {
                capturedUpdate = update;
                capturedEnvelope = envelope;
            }
        });
        author.recordChange([], 'upm', 1000, 1200);
        expect(capturedUpdate).toBeInstanceOf(Uint8Array);
        expect(capturedEnvelope).toBeTruthy();

        // Reopened window starts from baseline font-core (without author's offline edit).
        const reopened = new PatchSyncEngine('reopened-win');
        reopened.applyFullState(baselineCore);
        expect(reopened.getFontJsonSnapshot().upm).toBe(1000);

        // Sync-response imports _pendingDurabilityMessages (containing the waiting WAL row's envelope)
        // into reopened._collaborationLog BEFORE _finishInitialSyncAfterPages replays _unsentRowsAwaitingRoomState.
        importCollaborationMessageHistory(reopened, [], [capturedEnvelope]);
        const txId = collaborationMessageKey(capturedEnvelope);
        expect(
            reopened.getCollaborationLog().filter((item) => item.id === txId)
        ).toHaveLength(1);

        const adapter = new CloudAdapter({
            assetId: 'asset-seed-47003',
            websiteBaseUrl: 'https://example.test',
            documentId: 'font-core'
        });
        adapter._bridge = reopened;
        adapter._unsentRowsAwaitingRoomState = [
            {
                update: capturedUpdate,
                clientTransactionId: txId,
                collaborationMessage: capturedEnvelope
            }
        ];

        // Must apply cleanly (no MetadataFreeRemoteUpdateError) and keep collaborationLog deduplicated.
        expect(() =>
            adapter.applyUnsentRowsAwaitingRoomState({
                final: true,
                stage: 'initial-sync'
            })
        ).not.toThrow();
        expect(adapter.connectionLifecycleState.kind).not.toBe('stopped');
        expect(reopened.getFontJsonSnapshot().upm).toBe(1200);
        expect(
            reopened.getCollaborationLog().filter((item) => item.id === txId)
        ).toHaveLength(1);

        adapter.disconnect();
        author.destroy();
        reopened.destroy();
    });
});
