/**
 * Cycle 46 cloud-collab audit regression tests (FG-1, FG-3, FG-4, CO-1..CO-6).
 */
import * as Y from 'yjs';
import { CloudAdapter } from '../js/cloud-adapter';
import {
    CloudRefusalError,
    CloudRoomHttpError,
    parseRoomHttpErrorResponse,
    resetGlyphLogCursors
} from '../js/cloud-adapter-support';
import { CloudLiveSession } from '../js/cloud-live-session';
import { CloudPlugin } from '../js/filesystem-plugins/plugins/cloud-plugin';
import { cloudPluginCatchUpMethods } from '../js/filesystem-plugins/plugins/cloud-plugin-catch-up';

function makeJwt(expSecondsFromNow = 300, role = 'editor') {
    const header = Buffer.from(
        JSON.stringify({ alg: 'HS256', typ: 'JWT' })
    ).toString('base64url');
    const payload = Buffer.from(
        JSON.stringify({
            exp: Math.floor(Date.now() / 1000) + expSecondsFromNow,
            role
        })
    ).toString('base64url');
    return `${header}.${payload}.sig`;
}

function makeFakeWs(readyState = WebSocket.OPEN) {
    return {
        readyState,
        send: jest.fn(),
        close: jest.fn()
    };
}

describe('Cycle 46 cloud-collab audit fixes', () => {
    const originalFetch = global.fetch;

    afterEach(() => {
        delete window.__collabTrace;
        delete window.patchSyncEngine;
        delete window.fontManager;
        delete window.windowRole;
        resetGlyphLogCursors();
        global.fetch = originalFetch;
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    test('FG-1: sparse working set passes includeUnloaded: false in _catchUpFromCoreRevisionMap and live revision feed', () => {
        const enqueueSpy = jest.fn();
        const makeHost = (sparse) => ({
            _activeAssetSizeBridge: {
                hasSparseWorkingSet: () => sparse,
                listGlyphRevisionTokens: () => [
                    { glyphId: 'g1', revision: 'rev-1' }
                ],
                listLiveCatalogGlyphIds: () => ['g1'],
                hasResidentGlyphDocument: () => false
            },
            _seenGlyphRevisions: new Map(),
            _glyphRevisionSnapshotReady: true,
            _editingSubsetGlyphIdsForCatchUp: () => [],
            _staleGlyphIdsForCatchUp: () => [],
            _enqueueGlyphCatchUp: enqueueSpy
        });

        cloudPluginCatchUpMethods._catchUpFromCoreRevisionMap.call(
            makeHost(true)
        );
        expect(enqueueSpy).toHaveBeenLastCalledWith(
            ['g1'],
            { includeUnloaded: false },
            expect.any(Map)
        );

        cloudPluginCatchUpMethods._catchUpFromCoreRevisionMap.call(
            makeHost(false)
        );
        expect(enqueueSpy).toHaveBeenLastCalledWith(
            ['g1'],
            { includeUnloaded: true },
            expect.any(Map)
        );

        // Live revision feed listener in CloudPlugin._startTrackingActiveAssetSize
        let feedCallback = null;
        const plugin = new CloudPlugin();
        const pluginEnqueue = jest
            .spyOn(plugin, '_enqueueGlyphCatchUp')
            .mockImplementation(() => {});
        const sparseBridge = {
            hasSparseWorkingSet: () => true,
            getGlyphRevisionToken: () => 'rev-2',
            glyphHasCatchUpRevision: () => false,
            onCommittedChange: jest.fn(),
            offCommittedChange: jest.fn(),
            onCoreHydrated: jest.fn(),
            offCoreHydrated: jest.fn(),
            onGlyphRevisionFeed: (cb) => {
                feedCallback = cb;
                return () => {};
            }
        };
        plugin._startTrackingActiveAssetSize('asset-fg1', sparseBridge);
        plugin._glyphRevisionSnapshotReady = true;
        feedCallback(['g2'], { initial: false });
        expect(pluginEnqueue).toHaveBeenCalledWith(
            ['g2'],
            { includeUnloaded: false },
            expect.any(Map)
        );
        plugin._stopTrackingActiveAssetSize();
    });

    test('FG-3: resumeAfterSignIn refreshes credentials before reconnecting and derives read-only if demoted to viewer', async () => {
        const oldEditorToken = makeJwt(300, 'editor');
        const newViewerToken = makeJwt(300, 'viewer');
        const onReadOnly = jest.fn();
        const onWriteAccessLost = jest.fn();
        const refreshCredentials = jest.fn(async () => ({
            token: newViewerToken,
            roomUrl: 'wss://rooms.example/room/asset-fg3'
        }));
        const session = new CloudLiveSession({
            assetId: 'asset-fg3',
            websiteBaseUrl: 'https://example.test',
            token: oldEditorToken,
            roomUrl: 'wss://rooms.example/room/asset-fg3',
            bridge: {
                onLocalUpdate: () => () => {}
            },
            refreshCredentials,
            onReadOnly,
            onWriteAccessLost
        });
        const coreAdapter = {
            status: 'error',
            markSignedOut: jest.fn(),
            resumeAfterSignIn: jest.fn(),
            keepUnsentEditsWhileReadOnly: jest.fn(),
            disconnect: jest.fn()
        };
        session._transportStates.set('font-core', {
            kind: 'socket',
            adapter: coreAdapter
        });
        session._transitionSessionLifecycle({
            kind: 'signed-out',
            retryAttempts: 0,
            retryTimer: null
        });

        await session.resumeAfterSignIn();
        expect(refreshCredentials).toHaveBeenCalledTimes(1);
        expect(onReadOnly).toHaveBeenCalled();
        expect(coreAdapter.keepUnsentEditsWhileReadOnly).toHaveBeenCalled();
        expect(coreAdapter.resumeAfterSignIn).toHaveBeenCalledTimes(1);
        expect(session.readOnly).toBe(true);
        session.disconnect();
    });

    test('FG-3: resumeAfterSignIn aborts without resuming adapters if refresh returns 403 access-revoked', async () => {
        const forbidden = new Error('room-token request failed: 403');
        const refreshCredentials = jest.fn(async () => {
            throw forbidden;
        });
        const session = new CloudLiveSession({
            assetId: 'asset-fg3-403',
            websiteBaseUrl: 'https://example.test',
            token: makeJwt(300, 'editor'),
            roomUrl: 'wss://rooms.example/room/asset-fg3-403',
            bridge: {
                onLocalUpdate: () => () => {}
            },
            refreshCredentials
        });
        const coreAdapter = {
            status: 'error',
            markAccessRevoked: jest.fn(),
            resumeAfterSignIn: jest.fn(),
            disconnect: jest.fn()
        };
        session._transportStates.set('font-core', {
            kind: 'socket',
            adapter: coreAdapter
        });
        session._transitionSessionLifecycle({
            kind: 'signed-out',
            retryAttempts: 0,
            retryTimer: null
        });

        await session.resumeAfterSignIn();
        expect(session.sessionLifecycleState.kind).toBe('access-revoked');
        expect(coreAdapter.resumeAfterSignIn).not.toHaveBeenCalled();
        session.disconnect();
    });

    test('FG-4: residentClosureState transitions to exhausted-offline after 40 failures and recovers on window online event', async () => {
        jest.useFakeTimers();
        const plugin = new CloudPlugin();
        const bridge = {
            hasSparseWorkingSet: () => true,
            listSparseWorkingGlyphIds: () => ['g1'],
            glyphNameForId: () => 'A',
            onCommittedChange: jest.fn(),
            offCommittedChange: jest.fn(),
            onCoreHydrated: jest.fn(),
            offCoreHydrated: jest.fn(),
            onGlyphRevisionFeed: () => () => {}
        };
        window.patchSyncEngine = bridge;
        plugin._startTrackingActiveAssetSize('asset-fg4', bridge);
        expect(plugin.residentClosureState).toEqual({ kind: 'idle' });

        const hydrateSpy = jest
            .spyOn(plugin, 'ensureSparseHydration')
            .mockRejectedValueOnce(new Error('offline'))
            .mockResolvedValueOnce(['A']);

        await plugin._hydrateResidentClosure(40);
        expect(plugin.residentClosureState).toEqual({
            kind: 'exhausted-offline',
            attempts: 40
        });

        window.dispatchEvent(new Event('online'));
        expect(plugin.residentClosureState.kind).toBe('scheduled');
        expect(plugin.residentClosureState.attempt).toBe(0);

        jest.advanceTimersByTime(250);
        await Promise.resolve();
        await Promise.resolve();
        expect(hydrateSpy).toHaveBeenCalledTimes(2);
        expect(plugin.residentClosureState).toEqual({ kind: 'idle' });

        plugin._stopTrackingActiveAssetSize();
    });

    test('CO-1: _noteOwnRowsAcked does not poison document when peer rows are held in _heldUntilLoaded and resets _fullLoadRequested on socket abandon', () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-co1',
            websiteBaseUrl: 'https://example.test',
            documentId: 'glyph:g1'
        });
        const ws = makeFakeWs(WebSocket.OPEN);
        adapter._ws = ws;
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        adapter._appliedLogId = 5;
        adapter._bridge = {
            hasDocumentInstance: () => false,
            markDocumentBroken: jest.fn()
        };

        // Queue a peer row (logId 6) while doc is unloaded; flush holds it and requests socket close.
        adapter._queueInboundUpdate({
            update: new Uint8Array([1, 2]),
            logId: 6
        });
        // Own-row ack for logId 7 arrives before ws.onclose fires.
        adapter._noteOwnRowsAcked({ firstLogId: 7, lastLogId: 7 });

        expect(adapter._bridge.markDocumentBroken).not.toHaveBeenCalled();
        expect(adapter.heldUntilLoadedCount).toBe(1);
        expect(adapter._appliedLogId).toBe(5);
        expect(adapter.heldUntilLoadedState).toEqual(
            expect.objectContaining({
                kind: 'holding',
                fullLoadRequested: true
            })
        );

        // Abandoning socket state clears fullLoadRequested while preserving held deltas.
        adapter._abandonSocketState();
        expect(adapter.heldUntilLoadedState).toEqual(
            expect.objectContaining({
                kind: 'holding',
                fullLoadRequested: false
            })
        );
        expect(adapter.heldUntilLoadedCount).toBe(1);

        adapter.disconnect();
        expect(adapter.heldUntilLoadedState).toEqual({ kind: 'idle' });
        expect(adapter.heldUntilLoadedCount).toBe(0);
    });

    test('CO-2: CloudAdapter.restoreLoadedWalOutbox restores late-loaded WAL rows and queues them for send', async () => {
        const doc = new Y.Doc();
        doc.getMap('glyph').set('name', 'A');
        const update = Y.encodeStateAsUpdate(doc);
        const envelope = {
            transactionId: 'tx-co2-1',
            clientId: 'c1',
            timestamp: 1,
            localSequence: 1,
            metadata: { historyAction: 'commit', historyItemId: 'h1' },
            changes: [{ op: 'modify', path: 'glyphs.A' }]
        };
        const record = {
            assetId: 'asset-co2',
            documentId: 'font-core',
            clientTransactionId: 'tx-co2-1',
            dependsOn: [],
            collaborationMessage: envelope,
            updateBytes: update,
            state: 'applied',
            createdAt: Date.now(),
            attempts: 0
        };
        const fakeWal = {
            health: 'ready',
            isLoaded: true,
            pendingCount: 1,
            pendingCountFor: () => 1,
            recordsFor: () => [record],
            replayableRecords: () => [record],
            getRecord: () => record,
            isHeldStaged: () => false,
            hasPendingDependencies: () => false,
            onChange: () => () => {}
        };
        const adapter = new CloudAdapter({
            assetId: 'asset-co2',
            websiteBaseUrl: 'https://example.test',
            documentId: 'font-core',
            wal: fakeWal
        });
        const ws = makeFakeWs(WebSocket.OPEN);
        adapter._ws = ws;
        adapter._clientId = 'client-co2';
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        adapter._bridge = {
            getDocumentInstance: () => new Y.Doc(),
            applyRemoteUpdate: jest.fn(),
            advanceBroadcastLogCursor: jest.fn()
        };

        await adapter.restoreLoadedWalOutbox();
        await Promise.resolve();
        expect(adapter._bridge.applyRemoteUpdate).toHaveBeenCalledTimes(1);
        expect(ws.send).toHaveBeenCalledTimes(1);
        expect(
            adapter
                .unacknowledgedOutboundPackets()
                .map((packet) => packet.clientTransactionId)
        ).toEqual(['tx-co2-1']);
        adapter.disconnect();
    });

    test('CO-3: markAccessRevoked closes and detaches open socket and clears transient-hold timer', () => {
        jest.useFakeTimers();
        const adapter = new CloudAdapter({
            assetId: 'asset-co3',
            websiteBaseUrl: 'https://example.test',
            documentId: 'glyph:g1'
        });
        const ws = makeFakeWs(WebSocket.OPEN);
        adapter._ws = ws;
        adapter._clientId = 'c3';
        adapter._transitionInitialSync({
            kind: 'synced',
            serverStateApplied: true
        });
        adapter._holdOutboundTransient(1, 'tail_full');
        expect(adapter.outboundQueueState.kind).toBe('transient-hold');

        adapter.markAccessRevoked('Subscription ended');
        expect(ws.close).toHaveBeenCalledWith(4000, 'access-revoked');
        expect(adapter._ws).toBeNull();
        expect(adapter._clientId).toBeNull();
        expect(adapter.outboundQueueState.kind).toBe('idle');
        expect(adapter.connectionLifecycleState).toEqual({
            kind: 'stopped',
            reason: 'access-revoked',
            detail: 'Subscription ended'
        });
    });

    test('CO-4: GlyphRevisionFeedState clears requestInFlight on reply even when afterSeq > seq, and ConnectionLifecycleState owns authTimer and transient error', () => {
        jest.useFakeTimers();
        const adapter = new CloudAdapter({
            assetId: 'asset-co4',
            websiteBaseUrl: 'https://example.test',
            documentId: 'font-core'
        });
        const ws = makeFakeWs(WebSocket.OPEN);
        adapter._ws = ws;
        adapter._bridge = {
            applyGlyphRevisionFeed: jest.fn()
        };

        // Initial request sets requestInFlight = true.
        adapter._requestGlyphRevisions();
        expect(adapter.glyphRevisionFeedState).toEqual({
            kind: 'collecting-snapshot',
            seq: 0,
            requestInFlight: true,
            pages: []
        });
        expect(ws.send).toHaveBeenCalledTimes(1);

        // A reply with afterSeq > seq clears requestInFlight before re-requesting (no permanent wedge).
        adapter._handleGlyphRevisions({
            type: 'glyph-revisions',
            reply: true,
            afterSeq: 5,
            seq: 6,
            revisions: []
        });
        expect(ws.send).toHaveBeenCalledTimes(2);
        expect(adapter.glyphRevisionFeedState.requestInFlight).toBe(true);

        // Snapshot completion transitions collecting-snapshot -> live.
        adapter._handleGlyphRevisions({
            type: 'glyph-revisions',
            reply: true,
            afterSeq: 0,
            seq: 6,
            hasMore: false,
            revisions: [{ glyphId: 'g1', revision: 'r1' }]
        });
        expect(adapter.glyphRevisionFeedState).toEqual({
            kind: 'live',
            seq: 6,
            requestInFlight: false
        });

        // ConnectionLifecycleState 'authenticating' owns authTimer and auto-clears on transition.
        adapter._setStatus('authenticating');
        adapter._armAuthenticationTimeout(ws);
        expect(adapter.connectionLifecycleState.kind).toBe('authenticating');
        expect(adapter.connectionLifecycleState.authTimer).not.toBeNull();

        adapter._setStatus('syncing');
        expect(adapter.connectionLifecycleState.kind).toBe('syncing');
        expect(
            adapter.connectionLifecycleState.kind === 'authenticating'
                ? adapter.connectionLifecycleState.authTimer
                : null
        ).toBeNull();

        // Transient error is represented explicitly in ConnectionLifecycleState.
        adapter._setStatus('error', 'Transient problem');
        expect(adapter.connectionLifecycleState).toEqual({
            kind: 'error',
            generation: 0,
            detail: 'Transient problem'
        });
        expect(adapter.status).toBe('error');
        adapter.disconnect();
    });

    test('CO-5: _flushCatalogProjection uses _shallowFontJsonForGlyphs without calling full model.toJSON on single-glyph edits', () => {
        const plugin = new CloudPlugin();
        const fullToJsonSpy = jest.fn(() => ({
            format_specific: {},
            glyphs: []
        }));
        const glyphToJsonSpy = jest.fn(() => ({
            id: 'g1',
            name: 'A',
            layers: []
        }));
        window.fontManager = {
            currentFont: {
                babelfontData: {
                    format_specific: {
                        'space.counterpunch.cloud': {
                            glyphCatalog: {
                                g1: { glyphId: 'g1', name: 'A' }
                            },
                            codepointIndex: {}
                        }
                    },
                    glyphs: []
                },
                fontModel: {
                    toJSON: fullToJsonSpy,
                    resolveGlyphView: (name) =>
                        name === 'A' ? { toJSON: glyphToJsonSpy } : undefined
                }
            }
        };
        const syncDepsSpy = jest.fn();
        window.patchSyncEngine = {
            syncFontDepsFromFontJson: syncDepsSpy
        };

        plugin._enqueueCatalogProjection({
            catalogDirty: false,
            catalogFullRebuild: false,
            deletedGlyphIds: [],
            catalogGlyphs: [],
            addedGlyphIds: {},
            addedGlyphRecords: {},
            depsGlyphs: new Set(['A'])
        });

        expect(fullToJsonSpy).not.toHaveBeenCalled();
        expect(glyphToJsonSpy).toHaveBeenCalledTimes(1);
        expect(syncDepsSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                glyphs: [{ id: 'g1', name: 'A', layers: [] }]
            }),
            ['A'],
            undefined
        );
    });

    test('CO-6: parseRoomHttpErrorResponse decodes terminal refusals and transient room HTTP errors uniformly', async () => {
        const makeMockResponse = (status, bodyObj, headersMap = {}) => {
            const raw = JSON.stringify(bodyObj);
            const normalized = Object.fromEntries(
                Object.entries(headersMap).map(([k, v]) => [k.toLowerCase(), v])
            );
            return {
                status,
                headers: {
                    get: (name) => normalized[name.toLowerCase()] ?? null
                },
                text: async () => raw
            };
        };
        const refusalResp = makeMockResponse(409, {
            code: 'clock_gap',
            message: 'gap',
            seq: 3,
            client: 1,
            need: 2,
            have: 1
        });
        const refusalErr = await parseRoomHttpErrorResponse(refusalResp, {
            documentId: 'glyph:g1',
            seq: 3,
            attachStatusToRefusal: true,
            message: 'failed'
        });
        expect(refusalErr).toBeInstanceOf(CloudRefusalError);
        expect(refusalErr.code).toBe('clock_gap');
        expect(refusalErr.status).toBe(409);

        const promotedResp = makeMockResponse(422, {
            code: 'custom_permanent',
            message: 'bad payload',
            retryable: false
        });
        const promotedErr = await parseRoomHttpErrorResponse(promotedResp, {
            documentId: 'glyph:g1',
            seq: 4,
            attachStatusToRefusal: true,
            promoteTerminalRefusal: true,
            message: 'failed'
        });
        expect(promotedErr).toBeInstanceOf(CloudRefusalError);
        expect(promotedErr.code).toBe('custom_permanent');
        expect(promotedErr.status).toBe(422);

        const transientResp = makeMockResponse(
            503,
            { code: 'tail_full', retryable: true },
            { 'Retry-After': '2' }
        );
        const transientErr = await parseRoomHttpErrorResponse(transientResp, {
            documentId: 'glyph:g1',
            message: (status, body) => `err ${status} ${body?.code}`
        });
        expect(transientErr).toBeInstanceOf(CloudRoomHttpError);
        expect(transientErr.status).toBe(503);
        expect(transientErr.code).toBe('tail_full');
        expect(transientErr.retryAfterMs).toBe(2000);
        expect(transientErr.message).toBe('err 503 tail_full');
    });

    test('Seed 49003: server error "Room token expired" sets _staleAccessPending, transitions to connecting (not error), and closes with room-token-expired', () => {
        const statuses = [];
        const adapter = new CloudAdapter({
            assetId: 'asset-49003',
            websiteBaseUrl: 'https://example.test',
            documentId: 'font-core',
            onConnectionStatus: (status, detail) =>
                statuses.push({ status, detail })
        });
        const ws = makeFakeWs(WebSocket.OPEN);
        adapter._ws = ws;
        adapter._setStatus('connected');
        expect(adapter.connectionLifecycleState.kind).toBe('live');

        adapter._handleMessage(
            JSON.stringify({
                type: 'error',
                message: 'Room token expired'
            })
        );

        expect(adapter.isStaleAccessPending).toBe(true);
        expect(adapter.connectionLifecycleState.kind).toBe('connecting');
        expect(adapter.status).toBe('connecting');
        expect(statuses).not.toContainEqual(
            expect.objectContaining({ status: 'error' })
        );
        expect(ws.close).toHaveBeenCalledWith(4000, 'room-token-expired');
        adapter.disconnect();
    });
});
