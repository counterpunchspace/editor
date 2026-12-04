/**
 * Mega-Round 36 Collab / Network / Storage / WAL / Live-Session audit tests
 * (#1613.1, .2, .3, .4b, .5, .6, .7, .8).
 */
import * as Y from 'yjs';
import { CloudAdapter } from '../js/cloud-adapter';
import * as cloudAdapterSupport from '../js/cloud-adapter-support';
import {
    catchUpCloudDocument,
    loadedDocumentLogCursor,
    rememberLoadedDocumentLogCursor,
    resetGlyphLogCursors
} from '../js/cloud-adapter-support';
import { CloudDurableWal } from '../js/cloud-durable-wal';
import { CloudLiveSession } from '../js/cloud-live-session';
import { cloudPluginCatchUpMethods } from '../js/filesystem-plugins/plugins/cloud-plugin-catch-up';

function makeEnvelope(transactionId) {
    return {
        version: 1,
        transactionId,
        timestamp: Date.now(),
        source: 'local',
        windowId: 'win-1',
        label: 'Edit',
        summary: 'Edit',
        metadata: {
            historyItemId: transactionId,
            historyAction: 'commit',
            undoScope: 'glyph',
            changedGlyphNames: ['A'],
            changedLayerIds: [],
            workerReplayTargets: []
        },
        changes: []
    };
}

describe('Mega-Round 36 collab audit fixes (#1613)', () => {
    const originalFetch = globalThis.fetch;

    afterEach(() => {
        globalThis.fetch = originalFetch;
        resetGlyphLogCursors();
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    describe('#1613.1: catchUpCloudDocument 409 rebaseline_required does not advance cursor before /state succeeds', () => {
        test('retries /state after transient 503 without skipping missed log rows', async () => {
            const doc = new Y.Doc();
            const appliedBytes = [];
            const bridge = {
                getDocumentInstance: () => doc,
                hasResidentGlyphDocument: () => true,
                applyDocumentCatchUp: (_docId, bytes) => {
                    appliedBytes.push(bytes);
                    return true;
                }
            };
            rememberLoadedDocumentLogCursor(bridge, 'glyph:g1', 5, 'test');

            const requestedUrls = [];
            let stateCalls = 0;
            const checkpointBytes = new Uint8Array([1, 2, 3, 4]);
            const fetchSpy = jest.fn(async (url) => {
                const urlStr = String(url);
                requestedUrls.push(urlStr);
                if (urlStr.includes('/live')) {
                    return {
                        ok: false,
                        status: 409,
                        headers: new Headers(),
                        json: async () => ({
                            code: 'rebaseline_required',
                            lastCheckpointLogId: 20
                        })
                    };
                }
                stateCalls += 1;
                if (stateCalls === 1) {
                    return {
                        ok: false,
                        status: 503,
                        headers: new Headers(),
                        text: async () =>
                            JSON.stringify({ code: 'state_unavailable' })
                    };
                }
                return {
                    ok: true,
                    status: 200,
                    headers: new Headers({ 'X-Checkpoint-Log-Id': '20' }),
                    arrayBuffer: async () => checkpointBytes.buffer
                };
            });
            globalThis.fetch = fetchSpy;

            const ok = await catchUpCloudDocument({
                bridge,
                token: 'tok',
                roomUrl: 'https://rooms.example.test',
                websiteBaseUrl: 'https://site.example.test',
                assetId: 'asset-1',
                documentId: 'glyph:g1',
                maxAttempts: 3,
                wait: async () => {}
            });

            expect(ok).toBe(true);
            expect(fetchSpy).toHaveBeenCalledTimes(4);
            // Both /live calls must keep afterLogId=5 (never advance to 20 before /state applies).
            const liveUrls = requestedUrls.filter((u) => u.includes('/live'));
            expect(liveUrls).toHaveLength(2);
            for (const liveUrl of liveUrls) {
                expect(new URL(liveUrl).searchParams.get('afterLogId')).toBe(
                    '5'
                );
            }
            expect(appliedBytes).toHaveLength(1);
            expect(loadedDocumentLogCursor(bridge, 'glyph:g1')).toBe(20);
        });
    });

    describe('#1613.2: CloudAdapter triggers reconnect when ws.send throws on outbound flush or parted send', () => {
        test('_flushPendingOutboundUpdates reconnects and preserves unsent packet on ws.send throw', () => {
            jest.useFakeTimers();
            const wal = new CloudDurableWal();
            const envelope = makeEnvelope('tx-send-fail-1');
            const record = {
                assetId: 'asset-1',
                documentId: 'font-core',
                clientTransactionId: 'tx-send-fail-1',
                collaborationMessage: envelope,
                updateBytes: new Uint8Array([1, 2, 3]),
                createdAt: Date.now(),
                attempts: 0,
                state: 'applied'
            };
            wal._records.set('asset-1:font-core:tx-send-fail-1', record);

            const adapter = new CloudAdapter({
                assetId: 'asset-1',
                documentId: 'font-core',
                wal
            });
            const closeSpy = jest.fn();
            const ws = {
                readyState: 1,
                send: jest.fn(() => {
                    throw new Error('socket send failed');
                }),
                close: closeSpy
            };
            adapter._ws = ws;
            adapter._bridge = {};
            adapter._transitionInitialSync({
                kind: 'synced',
                serverStateApplied: true
            });
            adapter._applyStatusToLifecycle('connected');
            adapter._pendingOutboundPackets = [
                {
                    update: new Uint8Array([1, 2, 3]),
                    collaborationMessage: envelope,
                    clientTransactionId: 'tx-send-fail-1',
                    envelopeFitted: true
                }
            ];
            adapter._outboundFlushScheduled = true;

            adapter._flushPendingOutboundUpdates();

            expect(closeSpy).toHaveBeenCalledWith(4000, 'send-failed');
            expect(adapter._lastReconnectReason).toBe('send-failed');
            expect(
                adapter.connectionLifecycleState.kind === 'reconnecting'
                    ? adapter.connectionLifecycleState.timer
                    : null
            ).not.toBeNull();
            expect(adapter._pendingOutboundPackets).toHaveLength(1);
            expect(adapter._pendingOutboundPackets[0].clientTransactionId).toBe(
                'tx-send-fail-1'
            );
            adapter.disconnect();
        });

        test('_sendNextOutboundPart reconnects and preserves packet on ws.send throw', () => {
            jest.useFakeTimers();
            const wal = new CloudDurableWal();
            const adapter = new CloudAdapter({
                assetId: 'asset-1',
                documentId: 'font-core',
                wal
            });
            const closeSpy = jest.fn();
            const ws = {
                readyState: 1,
                send: jest.fn(() => {
                    throw new Error('part send failed');
                }),
                close: closeSpy
            };
            const packet = {
                update: new Uint8Array([1, 2, 3]),
                collaborationMessage: makeEnvelope('tx-part-fail-1'),
                clientTransactionId: 'tx-part-fail-1',
                envelopeFitted: true
            };
            adapter._ws = ws;
            adapter._bridge = {};
            adapter._transitionInitialSync({
                kind: 'synced',
                serverStateApplied: true
            });
            adapter._applyStatusToLifecycle('connected');
            adapter._transitionOutboundQueue({
                kind: 'sending',
                inFlight: [packet]
            });
            adapter._transitionOutboundQueue({
                kind: 'sending-parted',
                parted: {
                    ws,
                    packet,
                    parts: [
                        {
                            update: new Uint8Array([1, 2]),
                            collaborationMessage: makeEnvelope(
                                'tx-part-fail-1#part-1/2'
                            ),
                            clientTransactionId: 'tx-part-fail-1#part-1/2',
                            index: 0,
                            total: 2
                        },
                        {
                            update: new Uint8Array([3]),
                            collaborationMessage: packet.collaborationMessage,
                            clientTransactionId: 'tx-part-fail-1',
                            index: 1,
                            total: 2
                        }
                    ],
                    baseTransactionId: 'tx-part-fail-1',
                    next: 0,
                    inFlightSeq: null,
                    tailFullRetries: 0,
                    retryTimer: null
                }
            });

            adapter._sendNextOutboundPart();

            expect(closeSpy).toHaveBeenCalledWith(4000, 'send-failed');
            expect(adapter._lastReconnectReason).toBe('send-failed');
            expect(
                adapter.connectionLifecycleState.kind === 'reconnecting'
                    ? adapter.connectionLifecycleState.timer
                    : null
            ).not.toBeNull();
            expect(
                adapter.outboundQueueState.kind === 'sending-parted'
                    ? adapter.outboundQueueState.parted
                    : null
            ).toBeNull();
            expect(adapter._pendingOutboundPackets).toContain(packet);
            adapter.disconnect();
        });
    });

    describe('#1613.3: CloudAdapter ws.onopen reconnects if auth send throws', () => {
        test('does not stall in authenticating when initial auth send fails', async () => {
            jest.useFakeTimers();
            const instances = [];
            const OriginalWebSocket = globalThis.WebSocket;
            class FakeWebSocket {
                constructor(url) {
                    this.url = url;
                    this.readyState = 1;
                    this.close = jest.fn();
                    this.send = jest.fn(() => {
                        throw new Error('auth send failed');
                    });
                    instances.push(this);
                }
            }
            FakeWebSocket.OPEN = 1;
            FakeWebSocket.CLOSED = 3;
            globalThis.WebSocket = FakeWebSocket;

            const adapter = new CloudAdapter({
                assetId: 'asset-1',
                documentId: 'font-core'
            });
            try {
                await adapter._openWebSocket(
                    'tok-1',
                    'wss://rooms.example.test/room/asset-1/shards/font-core'
                );
                expect(instances).toHaveLength(1);
                const ws = instances[0];
                ws.onopen();

                expect(ws.close).toHaveBeenCalledWith(4000, 'auth-send-failed');
                expect(adapter._lastReconnectReason).toBe('auth-send-failed');
                expect(adapter.status).toBe('connecting');
                expect(
                    adapter.connectionLifecycleState.kind === 'reconnecting'
                        ? adapter.connectionLifecycleState.timer
                        : null
                ).not.toBeNull();
            } finally {
                adapter.disconnect();
                globalThis.WebSocket = OriginalWebSocket;
            }
        });
    });

    describe('#1613.4b: CloudDurableWal._emitChange isolates throwing listeners', () => {
        test('a throwing listener does not prevent subsequent listeners from running', () => {
            const wal = new CloudDurableWal();
            const warnSpy = jest
                .spyOn(console, 'warn')
                .mockImplementation(() => {});
            const first = jest.fn(() => {
                throw new Error('listener boom');
            });
            const second = jest.fn();
            wal.onChange(first);
            wal.onChange(second);

            expect(() => wal._emitChange()).not.toThrow();
            expect(first).toHaveBeenCalledTimes(1);
            expect(second).toHaveBeenCalledTimes(1);
            expect(warnSpy).toHaveBeenCalled();
            wal.close();
        });
    });

    describe('#1613.5: CloudLiveSession.waitForLayoutRoomsStored bounds auth refresh spin on persistent 403', () => {
        test('sleeps instead of spinning tightly when 403 persists after credential refresh', async () => {
            const freshJwt = [
                'eyJhbGciOiJIUzI1NiJ9',
                Buffer.from(
                    JSON.stringify({
                        role: 'editor',
                        exp: Math.floor((Date.now() + 600_000) / 1000)
                    })
                ).toString('base64url'),
                'sig'
            ].join('.');
            const refreshCredentials = jest.fn(async () => ({
                token: freshJwt,
                roomUrl: 'https://rooms.example.test'
            }));
            const session = new CloudLiveSession({
                assetId: 'asset-1',
                websiteBaseUrl: 'https://site.example.test',
                token: 'old-token',
                roomUrl: 'https://rooms.example.test',
                bridge: {
                    layoutDocumentIds: () => ['features'],
                    encodeDocumentState: () => new Uint8Array([1, 2, 3])
                },
                refreshCredentials
            });
            const sleepSpy = jest
                .spyOn(session, '_sleep')
                .mockImplementation(async () => true);
            let fetchCount = 0;
            globalThis.fetch = jest.fn(async () => {
                fetchCount += 1;
                if (fetchCount <= 2) {
                    return {
                        ok: false,
                        status: 403,
                        headers: new Headers()
                    };
                }
                return {
                    ok: true,
                    status: 200,
                    headers: new Headers(),
                    arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer
                };
            });

            await session.waitForLayoutRoomsStored(5_000);

            expect(refreshCredentials).toHaveBeenCalledTimes(1);
            expect(fetchCount).toBe(3);
            // Second 403 (after the one immediate refresh retry) must sleep before retrying.
            expect(sleepSpy).toHaveBeenCalledTimes(1);
            expect(sleepSpy).toHaveBeenCalledWith(500);
            session.disconnect();
        });
    });

    describe('#1613.6: _enqueueGlyphCatchUp clears in-flight flags when session is superseded', () => {
        test('clears bridge.noteGlyphCatchUpInFlight and _glyphCatchUpInFlight on stale session settle', async () => {
            let resolveCatchUp;
            const oldSession = {
                hasSyncedLiveDocument: () => false,
                catchUpDocuments: jest.fn(
                    () =>
                        new Promise((resolve) => {
                            resolveCatchUp = resolve;
                        })
                )
            };
            const newSession = {
                hasSyncedLiveDocument: () => false,
                catchUpDocuments: jest.fn(async () => [])
            };
            const noteInFlight = jest.fn();
            const bridge = {
                listGlyphRevisionTokens: () => [
                    { glyphId: 'g1', revision: 'rev-1' }
                ],
                hasResidentGlyphDocument: () => true,
                glyphHasCatchUpRevision: () => false,
                noteGlyphCatchUpInFlight: noteInFlight
            };
            const host = {
                _liveSession: oldSession,
                _activeAssetId: 'asset-1',
                _activeAssetSizeBridge: bridge,
                _seenGlyphRevisions: new Map(),
                _glyphRevisionSnapshotReady: true,
                _glyphCatchUpStates: new Map(),
                _glyphCatchUpInFlight: new Set(),
                _glyphCatchUpAgain: new Set(),
                _glyphCatchUpForceBody: new Set(),
                _glyphCatchUpAttempts: new Map(),
                _glyphCatchUpRetryIds: new Set(),
                _glyphCatchUpRetryTimer: null,
                _editingSubsetGlyphIdsForCatchUp: () => ['g1'],
                _glyphIdEligibleForCatchUp: () => true
            };

            cloudPluginCatchUpMethods._enqueueGlyphCatchUp.call(host, ['g1'], {
                includeUnloaded: true
            });
            expect(host._glyphCatchUpStates.get('glyph:g1')?.kind).toBe(
                'in-flight'
            );
            expect(noteInFlight).toHaveBeenCalledWith('glyph:g1', true);

            // Replace live session on the same bridge before catch-up settles.
            host._liveSession = newSession;
            resolveCatchUp(['glyph:g1']);
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(noteInFlight).toHaveBeenCalledWith('glyph:g1', false);
            expect(host._glyphCatchUpStates.get('glyph:g1')).toBeUndefined();
        });
    });

    describe('#1613.7: _catchUpFromCoreRevisionMap avoids O(catalog) glyphHasCatchUpRevision scans on sparse fonts', () => {
        test('only checks subset and resident glyphs when catalog is much larger than resident set', () => {
            const tokens = [];
            for (let i = 0; i < 500; i += 1) {
                tokens.push({ glyphId: `g${i}`, revision: `rev-${i}` });
            }
            const checked = [];
            const bridge = {
                listGlyphRevisionTokens: () => tokens,
                listLiveGlyphDocumentIds: () => ['glyph:g2', 'glyph:g5'],
                hasResidentGlyphDocument: (docId) =>
                    docId === 'glyph:g2' || docId === 'glyph:g5',
                hasSparseWorkingSet: () => true,
                glyphHasCatchUpRevision: (docId) => {
                    checked.push(docId);
                    return docId === 'glyph:g2';
                }
            };
            const enqueued = [];
            const host = {
                _liveSession: {},
                _activeAssetId: 'asset-1',
                _activeAssetSizeBridge: bridge,
                _seenGlyphRevisions: new Map(
                    tokens.map((t) => [t.glyphId, t.revision])
                ),
                _glyphRevisionSnapshotReady: true,
                _glyphCatchUpStates: new Map(),
                _glyphCatchUpInFlight: new Set(),
                _glyphCatchUpAgain: new Set(),
                _glyphCatchUpForceBody: new Set(),
                _glyphCatchUpAttempts: new Map(),
                _glyphCatchUpRetryIds: new Set(),
                _glyphCatchUpRetryTimer: null,
                _editingSubsetGlyphIdsForCatchUp: () => ['g1'],
                _staleGlyphIdsForCatchUp:
                    cloudPluginCatchUpMethods._staleGlyphIdsForCatchUp,
                _glyphIdEligibleForCatchUp:
                    cloudPluginCatchUpMethods._glyphIdEligibleForCatchUp,
                _enqueueGlyphCatchUp: (ids) => {
                    enqueued.push(...ids);
                }
            };

            cloudPluginCatchUpMethods._catchUpFromCoreRevisionMap.call(host);

            // Should only check g1 (subset), g2 (resident), g5 (resident) — not all 500!
            expect(checked.sort()).toEqual([
                'glyph:g1',
                'glyph:g2',
                'glyph:g5'
            ]);
            expect(enqueued.sort()).toEqual(['g1', 'g5']);
        });
    });

    describe('#1613.8: dead formatPackHttpError removed from cloud-adapter-support', () => {
        test('formatPackHttpError is no longer exported', () => {
            expect('formatPackHttpError' in cloudAdapterSupport).toBe(false);
        });
    });
});
