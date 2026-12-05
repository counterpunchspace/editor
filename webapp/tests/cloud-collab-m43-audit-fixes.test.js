/**
 * Targeted regression tests for Cycle 43 cloud-collab audit fixes
 * (FG-1–FG-4, CO-1–CO-6).
 */

const Y = require('yjs');
jest.mock('@playwright/test', () => ({ expect: {} }));
const { CloudAdapter } = require('../js/cloud-adapter');
const {
    CloudRefusalError,
    catchUpCloudDocument,
    planOutboundPartsOrThrow,
    publishCloudDocumentUpdate
} = require('../js/cloud-adapter-support');
const {
    CloudPartedInboundBuffer,
    planOutboundParts
} = require('../js/cloud-adapter-outbound-parts');
const { CloudLiveSession } = require('../js/cloud-live-session');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');
const {
    cloudPluginCatchUpMethods
} = require('../js/filesystem-plugins/plugins/cloud-plugin-catch-up');
const { collaborationMessageKey } = require('../js/collaboration-message');
const { ClockGapError } = require('../js/yjs-update-integrity');
const {
    MAX_YJS_PACKET_BYTES
} = require('../js/generated/collab-protocol-limits');
const {
    FONT_CORE_DOCUMENT_ID
} = require('../js/filesystem-plugins/cloud-document-set');

function makeJwtToken(payload) {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString(
        'base64url'
    );
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${header}.${body}.sig`;
}

function makeSession(overrides = {}) {
    const bridge = {
        getDocumentInstance: jest.fn(() => null),
        onLocalUpdate: jest.fn(() => () => {}),
        onDocumentLoaded: jest.fn(() => () => {}),
        markDocumentBroken: jest.fn(),
        ...overrides.bridge
    };
    return new CloudLiveSession({
        assetId: 'asset-m43',
        websiteBaseUrl: 'https://example.test',
        token: makeJwtToken({
            role: 'editor',
            exp: Math.floor(Date.now() / 1000) + 3600
        }),
        roomUrl: 'wss://rooms.example.test/room/asset-m43',
        bridge,
        ...overrides
    });
}

function makeEnvelope(txId, part) {
    return {
        transactionId: txId,
        actor: { clientId: 'peer-A' },
        timestamp: 1,
        localSequence: 1,
        metadata: { historyAction: 'commit', historyItemId: txId },
        changes: [],
        ...(part ? { part } : {})
    };
}

function makeYUpdate(clientId, key, value) {
    const doc = new Y.Doc();
    doc.clientID = clientId;
    doc.getMap('m').set(key, value);
    return Y.encodeStateAsUpdate(doc);
}

describe('Cycle 43 cloud-collab audit fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    describe('FG-1: _partedInbound does not eagerly flush on ownRow or independent peer rows', () => {
        test('interleaved ownRow and independent peer row keep leading part held and preserve earliest _partedHeldFromLogId', () => {
            const adapter = new CloudAdapter({
                assetId: 'asset-1',
                documentId: 'glyph:g1'
            });
            const doc = new Y.Doc();
            const applied = [];
            adapter._bridge = {
                getDocumentInstance: () => doc,
                hasResidentGlyphDocument: () => true,
                applyRemoteUpdate: jest.fn((update, _o, msgs) => {
                    applied.push({ update, msgs });
                }),
                applyYDocUpdateSilent: jest.fn(),
                markDocumentBroken: jest.fn()
            };
            adapter._transitionInitialSync({
                kind: 'synced',
                serverStateApplied: true
            });
            adapter._appliedLogId = 9;

            const part1 = makeYUpdate(10, 'p1', 'v1');
            const part2 = makeYUpdate(10, 'p2', 'v2');
            const peerB = makeYUpdate(20, 'b', 'vb');
            const envPart2 = makeEnvelope('tx-big');
            const envPart1 = makeEnvelope('tx-big#part-1/2', {
                of: collaborationMessageKey(envPart2),
                index: 0,
                total: 2
            });
            const envPeerB = makeEnvelope('tx-b');

            adapter._pendingInboundUpdates = [
                {
                    logId: 10,
                    update: part1,
                    collaborationMessages: [envPart1],
                    clientId: 'peer-A'
                },
                {
                    logId: 11,
                    ownRow: true,
                    update: new Uint8Array(),
                    clientId: 'self'
                },
                {
                    logId: 12,
                    update: peerB,
                    collaborationMessages: [envPeerB],
                    clientId: 'peer-B'
                }
            ];
            adapter._inboundFlushScheduled = true;
            adapter._flushPendingInboundUpdates();

            // Leading part is still held; only peer-B's independent row applied.
            expect(adapter._partedInbound.size).toBe(1);
            expect(adapter._partedInbound.earliestHeldLogId()).toBe(10);
            expect(adapter._appliedLogId).toBe(12);
            expect(applied).toHaveLength(1);
            expect(applied[0].msgs[0].transactionId).toBe('tx-b');

            // Socket drop rewinds _appliedLogId to 9 (before logId 10).
            adapter._abandonSocketState();
            expect(adapter._appliedLogId).toBe(9);
            expect(adapter._partedInbound.earliestHeldLogId()).toBeNull();
            expect(adapter._partedInbound.size).toBe(0);

            // Re-hold part1 then complete with part2 -> merged atomic apply.
            adapter._transitionInitialSync({
                kind: 'synced',
                serverStateApplied: true
            });
            adapter._appliedLogId = 9;
            adapter._pendingInboundUpdates = [
                {
                    logId: 10,
                    update: part1,
                    collaborationMessages: [envPart1],
                    clientId: 'peer-A'
                },
                {
                    logId: 11,
                    update: part2,
                    collaborationMessages: [envPart2],
                    clientId: 'peer-A'
                }
            ];
            adapter._inboundFlushScheduled = true;
            adapter._flushPendingInboundUpdates();
            expect(adapter._partedInbound.size).toBe(0);
            expect(adapter._partedInbound.earliestHeldLogId()).toBeNull();
            expect(applied).toHaveLength(2);
            expect(applied[1].msgs[0].transactionId).toBe('tx-big');

            adapter.disconnect();
        });

        test('ClockGapError on a dependent peer row flushes held parts and retries once', () => {
            const adapter = new CloudAdapter({
                assetId: 'asset-1',
                documentId: 'glyph:g1'
            });
            const doc = new Y.Doc();
            let flushed = false;
            const applyRemoteUpdate = jest.fn(() => {
                if (!flushed) {
                    throw new ClockGapError('glyph:g1', 'gap', 2, 1, 10);
                }
            });
            adapter._bridge = {
                getDocumentInstance: () => doc,
                hasResidentGlyphDocument: () => true,
                applyRemoteUpdate,
                applyDocumentCheckpoint: jest.fn(() => {
                    flushed = true;
                }),
                applyFullState: jest.fn(() => {
                    flushed = true;
                }),
                markDocumentBroken: jest.fn()
            };
            adapter._transitionInitialSync({
                kind: 'synced',
                serverStateApplied: true
            });
            adapter._appliedLogId = 9;

            const part1 = makeYUpdate(10, 'p1', 'v1');
            const depRow = makeYUpdate(10, 'dep', 'vdep');
            adapter._pendingInboundUpdates = [
                {
                    logId: 10,
                    update: part1,
                    collaborationMessages: [
                        makeEnvelope('tx-big#part-1/2', {
                            of: 'tx-big',
                            index: 0,
                            total: 2
                        })
                    ],
                    clientId: 'peer-A'
                },
                {
                    logId: 11,
                    update: depRow,
                    collaborationMessages: [makeEnvelope('tx-dep')],
                    clientId: 'peer-A'
                }
            ];
            adapter._inboundFlushScheduled = true;
            adapter._flushPendingInboundUpdates();

            expect(flushed).toBe(true);
            expect(applyRemoteUpdate).toHaveBeenCalledTimes(2);
            expect(adapter._bridge.markDocumentBroken).not.toHaveBeenCalled();
            expect(adapter._partedInbound.size).toBe(0);
            expect(adapter._appliedLogId).toBe(11);
            adapter.disconnect();
        });
    });

    describe('FG-2 & CO-1: DrawingGeometryIntegrityError bounded retry + terminal catch-up absorption', () => {
        test('DrawingGeometryIntegrityError at tail schedules bounded retries before marking terminal', () => {
            const plugin = new CloudPlugin();
            plugin._activeAssetId = 'asset-1';
            const geometryError = new Error('contour mismatch');
            geometryError.name = 'DrawingGeometryIntegrityError';

            const bridge = {
                hasResidentGlyphDocument: () => true,
                materializeResidentCatalogGlyph: jest.fn(() => {
                    throw geometryError;
                }),
                markDocumentBroken: jest.fn(),
                noteGlyphCatchUpPending: jest.fn(),
                noteGlyphCatchUpInFlight: jest.fn(),
                glyphNameForId: () => 'A'
            };
            const target = { documentId: 'glyph:g1', expectedRevision: 'r1' };
            const reachedTail = new Set(['glyph:g1']);

            // Attempts 1..7 retry instead of marking terminal.
            for (let attempt = 1; attempt <= 7; attempt += 1) {
                const retryIds = [];
                cloudPluginCatchUpMethods._settleOneGlyphCatchUp.call(
                    plugin,
                    bridge,
                    target,
                    reachedTail,
                    retryIds
                );
                expect(retryIds).toEqual(['g1']);
                expect(bridge.markDocumentBroken).not.toHaveBeenCalled();
                expect(plugin.getGlyphCatchUpState('glyph:g1')?.kind).not.toBe(
                    'terminal'
                );
            }

            // Attempt 8 exhausts bounded retries and transitions to terminal.
            const finalRetries = [];
            cloudPluginCatchUpMethods._settleOneGlyphCatchUp.call(
                plugin,
                bridge,
                target,
                reachedTail,
                finalRetries
            );
            expect(finalRetries).toEqual([]);
            expect(bridge.markDocumentBroken).toHaveBeenCalledWith(
                'glyph:g1',
                geometryError
            );
            expect(plugin.getGlyphCatchUpState('glyph:g1')).toEqual({
                kind: 'terminal',
                error: geometryError
            });
        });

        test('CO-1: terminal GlyphCatchUpState is skipped in _enqueueGlyphCatchUp and never overwritten', () => {
            const plugin = new CloudPlugin();
            const catchUpDocuments = jest.fn(async () => []);
            plugin._liveSession = { catchUpDocuments };
            plugin._activeAssetId = 'asset-1';
            plugin._activeAssetSizeBridge = {
                listGlyphRevisionTokens: () => [
                    { glyphId: 'g1', revision: 'r2' }
                ],
                hasResidentGlyphDocument: () => true,
                glyphHasCatchUpRevision: () => false,
                glyphNameForId: () => 'A',
                noteGlyphCatchUpInFlight: jest.fn()
            };

            const terminalErr = new Error('broken');
            plugin._glyphCatchUpStates.set('glyph:g1', {
                kind: 'terminal',
                error: terminalErr
            });

            // Enqueue must skip terminal documents without calling catchUpDocuments.
            plugin.markGlyphCatchUpForceBody('g1');
            expect(plugin.getGlyphCatchUpState('glyph:g1')).toEqual({
                kind: 'terminal',
                error: terminalErr
            });
            plugin._enqueueGlyphCatchUp(['g1'], { includeUnloaded: true });
            expect(catchUpDocuments).not.toHaveBeenCalled();
            expect(plugin.getGlyphCatchUpState('glyph:g1')?.kind).toBe(
                'terminal'
            );
        });
    });

    describe('FG-3, CO-2, CO-3, CO-6: CloudLiveSession lifecycle, barrier, refresh token, ProjectedMap', () => {
        test('FG-3: access-revoked cannot resume via resumeAfterSignIn; signed-out -> active resets credentials & outboxes', () => {
            const session = makeSession();
            const coreAdapter = {
                status: 'connected',
                markAccessRevoked: jest.fn(),
                markSignedOut: jest.fn(),
                resumeAfterSignIn: jest.fn(),
                disconnect: jest.fn()
            };
            session._transportStates.set(FONT_CORE_DOCUMENT_ID, {
                kind: 'socket',
                adapter: coreAdapter
            });

            // access-revoked blocks resumeAfterSignIn
            session.markAccessRevoked('Removed from font');
            expect(session.sessionLifecycleState).toEqual({
                kind: 'access-revoked',
                detail: 'Removed from font'
            });
            session.resumeAfterSignIn();
            expect(session.sessionLifecycleState.kind).toBe('access-revoked');
            expect(coreAdapter.resumeAfterSignIn).not.toHaveBeenCalled();
            session.disconnect();

            // signed-out -> active invalidates _credentialsFetchedAt & resets outbox attempts/refreshed
            const session2 = makeSession();
            const adapter2 = {
                status: 'connecting',
                markSignedOut: jest.fn(),
                resumeAfterSignIn: jest.fn(),
                disconnect: jest.fn()
            };
            session2._transportStates.set(FONT_CORE_DOCUMENT_ID, {
                kind: 'socket',
                adapter: adapter2
            });
            session2._credentialRefreshState.fetchedAt = Date.now();
            const outbox = session2._httpOutbox('glyph:g1');
            outbox.phase.attempts = 4;
            outbox.phase.refreshed = true;
            outbox.phase.lastRefreshedToken = session2._token;

            session2._transitionSessionLifecycle({
                kind: 'signed-out',
                retryAttempts: 0,
                retryTimer: null
            });
            expect(session2.sessionLifecycleState.kind).toBe('signed-out');
            session2.resumeAfterSignIn();
            expect(session2.sessionLifecycleState).toEqual({
                kind: 'active',
                writeAccess: 'writable'
            });
            expect(session2._credentialRefreshState.fetchedAt).toBe(0);
            expect(outbox.phase.attempts).toBe(0);
            expect(outbox.phase.refreshed).toBe(false);
            expect(outbox.phase.lastRefreshedToken).toBeNull();
            expect(adapter2.resumeAfterSignIn).toHaveBeenCalledTimes(1);
            session2.disconnect();
        });

        test('FG-3: keepUnsentEditsAfterWriteAccessLost suppresses post-disconnect callbacks', async () => {
            const onWriteAccessLost = jest.fn();
            const onConnectionStatus = jest.fn();
            const session = makeSession({
                onWriteAccessLost,
                onConnectionStatus
            });
            let releaseEnqueue;
            const pendingEnqueue = new Promise((resolve) => {
                releaseEnqueue = resolve;
            });
            session._httpEnqueueInFlight.add(pendingEnqueue);

            const handling = session.keepUnsentEditsAfterWriteAccessLost();
            expect(session.sessionLifecycleState.kind).toBe('active');
            expect(session.sessionLifecycleState.writeAccess).toBe(
                'losing-write-access'
            );

            session.disconnect();
            expect(session.sessionLifecycleState).toEqual({
                kind: 'disconnected'
            });
            releaseEnqueue();
            await handling;

            expect(onWriteAccessLost).not.toHaveBeenCalled();
            expect(onConnectionStatus).not.toHaveBeenCalled();
        });

        test('CO-2: reconnect arriving during in-flight ready barrier triggers rerun instead of dropping', async () => {
            const session = makeSession();
            let resolveFirstFlush;
            let flushCalls = 0;
            session._waitForLiveTransportSynced = jest.fn(async () => {});
            session._catchUpLiveSubsetAndDeps = jest.fn(async () => {});
            session._replayPendingHttpWal = jest.fn(async () => {});
            session.flushPendingHttpPublishes = jest.fn(() => {
                flushCalls += 1;
                if (flushCalls === 1) {
                    return new Promise((resolve) => {
                        resolveFirstFlush = resolve;
                    });
                }
                return Promise.resolve();
            });

            const firstBarrier = session._runSessionReadyBarrier();
            expect(session.readyBarrierState.kind).toBe('running');
            expect(session.readyBarrierState.rerunRequested).toBe(false);

            // Second reconnect arrives while first barrier is in flight.
            const secondBarrier = session._runSessionReadyBarrier();
            expect(secondBarrier).toBe(firstBarrier);
            expect(session.readyBarrierState.rerunRequested).toBe(true);

            // Let the barrier reach flushPendingHttpPublishes.
            for (let i = 0; i < 6 && !resolveFirstFlush; i += 1) {
                await Promise.resolve();
            }
            resolveFirstFlush();
            await firstBarrier;

            expect(flushCalls).toBe(2);
            expect(session._catchUpLiveSubsetAndDeps).toHaveBeenCalledTimes(2);
            expect(session.readyBarrierState).toEqual({ kind: 'idle' });
            session.disconnect();
        });

        test('CO-3: HTTP outbox forces credential refresh again when token expires after earlier refresh', async () => {
            const expiredToken = makeJwtToken({
                role: 'editor',
                exp: Math.floor(Date.now() / 1000) - 60
            });
            const freshToken = makeJwtToken({
                role: 'editor',
                exp: Math.floor(Date.now() / 1000) + 3600
            });
            const refreshCredentials = jest.fn(async () => ({
                token: freshToken,
                roomUrl: 'wss://rooms.example.test/room/asset-m43'
            }));
            const session = makeSession({
                token: expiredToken,
                refreshCredentials
            });
            const outbox = session._httpOutbox('glyph:g1');
            // Simulate a previous refresh whose token has now expired.
            outbox.phase.refreshed = true;
            outbox.phase.lastRefreshedToken = expiredToken;
            outbox.packets.push({
                clientTransactionId: 'tx-1',
                update: new Uint8Array([1, 2, 3]),
                collaborationMessage: {
                    transactionId: 'tx-1',
                    changes: []
                },
                seq: 1,
                partSeqs: null,
                walRecord: null,
                written: true,
                envelopeFitted: true
            });

            const origFetch = global.fetch;
            global.fetch = jest.fn(async () => ({
                ok: false,
                status: 401,
                headers: new Headers(),
                text: async () => ''
            }));
            try {
                await session._publishHttpHead('glyph:g1', outbox);
            } finally {
                global.fetch = origFetch;
            }

            expect(refreshCredentials).toHaveBeenCalledTimes(1);
            expect(outbox.phase.lastRefreshedToken).toBe(freshToken);
            session.disconnect();
        });

        test('CO-6: ProjectedMap iterates lazily and reports exact size without extra array copies', () => {
            const session = makeSession();
            const a1 = { disconnect: jest.fn() };
            const a2 = { disconnect: jest.fn() };
            session._transportStates.set('font-core', {
                kind: 'socket',
                adapter: a1
            });
            session._transportStates.set('glyph:g1', {
                kind: 'socket',
                adapter: a2
            });

            expect(session.liveDocumentIds().length).toBe(2);
            expect([...session.liveDocumentIds()]).toEqual([
                'font-core',
                'glyph:g1'
            ]);
            expect([
                ...[...session._iterLiveAdapters()].map(([, a]) => a)
            ]).toEqual([a1, a2]);
            session.disconnect();
        });
    });

    describe('FG-4: planOutboundPartsOrThrow throws terminal update_too_large before wire send', () => {
        test('throws CloudRefusalError(update_too_large) when an oversized update cannot be split', async () => {
            // Single indivisible Y.Map string larger than MAX_YJS_PACKET_BYTES.
            const doc = new Y.Doc();
            doc.getMap('m').set(
                'blob',
                'x'.repeat(MAX_YJS_PACKET_BYTES + 1024)
            );
            const hugeUpdate = Y.encodeStateAsUpdate(doc);

            expect(planOutboundParts({ update: hugeUpdate })).toBeNull();
            expect(() =>
                planOutboundPartsOrThrow('glyph:g1', { update: hugeUpdate })
            ).toThrow(CloudRefusalError);
            try {
                planOutboundPartsOrThrow('glyph:g1', { update: hugeUpdate });
            } catch (error) {
                expect(error).toBeInstanceOf(CloudRefusalError);
                expect(error.code).toBe('update_too_large');
            }

            // HTTP path also refuses before touching fetch.
            const fetchSpy = jest.fn();
            const origFetch = global.fetch;
            global.fetch = fetchSpy;
            try {
                await expect(
                    publishCloudDocumentUpdate({
                        token: 'tok',
                        roomUrl: 'wss://rooms.example.test/room/asset-1',
                        websiteBaseUrl: 'https://example.test',
                        assetId: 'asset-1',
                        documentId: 'glyph:g1',
                        update: hugeUpdate,
                        clientId: 'http:test',
                        seq: 1
                    })
                ).rejects.toMatchObject({
                    name: 'CloudRefusalError',
                    code: 'update_too_large'
                });
                expect(fetchSpy).not.toHaveBeenCalled();
            } finally {
                global.fetch = origFetch;
            }
        });
    });

    describe('CO-4: OpenAssetState is the single source of truth in CloudPlugin', () => {
        test('cleanup and _disconnectCurrent transition openAssetState cleanly to idle', async () => {
            jest.useFakeTimers();
            const plugin = new CloudPlugin();
            plugin._openAssetInternal = jest.fn(async () => {
                throw new TypeError('Failed to fetch');
            });

            await expect(plugin.openAsset('asset-1')).rejects.toThrow(
                'Failed to fetch'
            );
            expect(plugin.openAssetState.kind).toBe('retry-scheduled');
            expect(
                plugin.openAssetState.kind === 'retry-scheduled' ||
                    plugin.openAssetState.kind === 'retrying'
                    ? plugin.openAssetState.cancel
                    : null
            ).toBeTruthy();

            plugin._disconnectCurrent();
            expect(plugin.openAssetState.kind).toBe('idle');
            expect(
                plugin.openAssetState.kind === 'retry-scheduled' ||
                    plugin.openAssetState.kind === 'retrying'
                    ? plugin.openAssetState.cancel
                    : null
            ).toBeNull();
            expect(plugin.openAssetState.kind === 'retrying').toBe(false);
        });
    });

    describe('CO-5 & CO-6: CloudAdapter _status sync on reconnect and lazy _wal allocation', () => {
        test('CO-5: _transitionLifecycle from error to connecting clears stale error _status', () => {
            jest.useFakeTimers();
            const adapter = new CloudAdapter({ assetId: 'asset-1' });
            adapter._setStatus('error', 'open failed');
            expect(adapter.status).toBe('error');

            adapter._transitionLifecycle({
                kind: 'reconnecting',
                generation: 1,
                attempt: 1,
                timer: null
            });
            adapter._transitionLifecycle({ kind: 'connecting', generation: 1 });
            expect(adapter.status).toBe('connecting');
            adapter.disconnect();
        });

        test('CO-6: HTTP-only CloudAdapter does not allocate CloudDurableWal before disconnect', () => {
            const adapter = new CloudAdapter({ assetId: 'asset-1' });
            expect(adapter._walInstance).toBeNull();
            adapter.disconnect();
            expect(adapter._walInstance).toBeNull();
        });
    });

    describe('Fuzz oracle: onlyMetricsKeyGeometryChanged handles 3-decimal off-curves', () => {
        const {
            onlyMetricsKeyGeometryChanged
        } = require('./helpers/cloud-collab-fuzz');

        const baseDrawing = {
            width: 500,
            shapes: [
                {
                    closed: true,
                    nodes: [
                        [100, 0, 'L', 0],
                        [133.333, 100, 'O', 0],
                        [166.667, 200, 'O', 0],
                        [200, 300, 'C', 1]
                    ]
                }
            ],
            anchors: [['top', 150.333, 600]],
            guides: []
        };

        test('allowHorizontalShift=true with shift=0 and width-only change on 3-decimal .333/.667 returns true', () => {
            const nextDrawing = { ...baseDrawing, width: 525 };
            expect(
                onlyMetricsKeyGeometryChanged(
                    JSON.stringify(baseDrawing),
                    JSON.stringify(nextDrawing),
                    true
                )
            ).toBe(true);
        });

        test('uniform shift=12.5 with 3-decimal coordinates returns true', () => {
            const nextDrawing = {
                ...baseDrawing,
                width: 512.5,
                shapes: [
                    {
                        closed: true,
                        nodes: [
                            [112.5, 0, 'L', 0],
                            [145.833, 100, 'O', 0],
                            [179.167, 200, 'O', 0],
                            [212.5, 300, 'C', 1]
                        ]
                    }
                ],
                anchors: [['top', 162.833, 600]]
            };
            expect(
                onlyMetricsKeyGeometryChanged(
                    JSON.stringify(baseDrawing),
                    JSON.stringify(nextDrawing),
                    true
                )
            ).toBe(true);
        });

        test('non-uniform node mutation returns false', () => {
            const nextDrawing = {
                ...baseDrawing,
                width: 512.5,
                shapes: [
                    {
                        closed: true,
                        nodes: [
                            [112.5, 0, 'L', 0],
                            [145.833, 100, 'O', 0],
                            [190.0, 200, 'O', 0],
                            [212.5, 300, 'C', 1]
                        ]
                    }
                ],
                anchors: [['top', 162.833, 600]]
            };
            expect(
                onlyMetricsKeyGeometryChanged(
                    JSON.stringify(baseDrawing),
                    JSON.stringify(nextDrawing),
                    true
                )
            ).toBe(false);
        });
    });

    describe('Sparse unloaded catch-up: non-resident glyph fetches folded /state before /live', () => {
        test('unloaded seeded glyph downloads folded /state in 1 GET instead of hitting ClockGapError on /live?afterLogId=0', async () => {
            const fullDoc = new Y.Doc();
            fullDoc.clientID = 101;
            fullDoc.getMap('glyph').set('name', 'p');
            const fullState = Y.encodeStateAsUpdate(fullDoc);

            let resident = false;
            const appliedStates = [];
            const bridge = {
                hasResidentGlyphDocument: () => resident,
                getDocumentInstance: () => (resident ? fullDoc : null),
                applyDocumentCatchUp: jest.fn((_docId, bytes) => {
                    appliedStates.push(bytes);
                    resident = true;
                    return true;
                })
            };

            const urls = [];
            const origFetch = global.fetch;
            global.fetch = jest.fn(async (input) => {
                urls.push(String(input));
                return {
                    ok: true,
                    status: 200,
                    headers: new Headers({ 'X-Checkpoint-Log-Id': '30' }),
                    arrayBuffer: async () => fullState.slice().buffer
                };
            });
            try {
                const ok = await catchUpCloudDocument({
                    bridge,
                    token: 'tok',
                    roomUrl: 'wss://rooms.example.test/room/asset-1',
                    websiteBaseUrl: 'https://example.test',
                    assetId: 'asset-1',
                    documentId: 'glyph:p-id',
                    expectedRevision: 'rev-57'
                });
                expect(ok).toBe(true);
                expect(urls).toHaveLength(1);
                expect(urls[0]).toContain('/shards/glyph/p-id/state');
                expect(appliedStates).toHaveLength(1);
            } finally {
                global.fetch = origFetch;
            }
        });

        test('brand-new unseeded glyph (404 on /state) falls back cleanly to /live?afterLogId=0', async () => {
            const urls = [];
            const origFetch = global.fetch;
            global.fetch = jest.fn(async (input) => {
                const url = String(input);
                urls.push(url);
                if (url.includes('/state')) {
                    return {
                        ok: false,
                        status: 404,
                        headers: new Headers(),
                        text: async () => ''
                    };
                }
                return {
                    ok: true,
                    status: 200,
                    headers: new Headers({
                        'content-type': 'application/json'
                    }),
                    json: async () => ({
                        update: Buffer.from([1, 2, 3]).toString('base64')
                    })
                };
            });
            const bridge = {
                hasResidentGlyphDocument: () => false,
                getDocumentInstance: () => null,
                applyDocumentCatchUp: jest.fn(() => true)
            };
            try {
                const ok = await catchUpCloudDocument({
                    bridge,
                    token: 'tok',
                    roomUrl: 'wss://rooms.example.test/room/asset-1',
                    websiteBaseUrl: 'https://example.test',
                    assetId: 'asset-1',
                    documentId: 'glyph:new-id'
                });
                expect(ok).toBe(true);
                expect(urls).toHaveLength(2);
                expect(urls[0]).toContain('/shards/glyph/new-id/state');
                expect(urls[1]).toContain('/shards/glyph/new-id/live');
                expect(urls[1]).toContain('afterLogId=0');
            } finally {
                global.fetch = origFetch;
            }
        });
    });
});
