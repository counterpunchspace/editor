/**
 * Cycle 45 cloud-collab audit regression tests (FG-1..FG-4, CO-1..CO-5, SY-2).
 */
import { CloudAdapter } from '../js/cloud-adapter';
import {
    catchUpCloudDocument,
    loadedDocumentLogCursor,
    rememberLoadedDocumentLogCursor,
    resetGlyphLogCursors
} from '../js/cloud-adapter-support';
import { documentIsLoaded } from '../js/cloud-adapter-held-deltas';
import { CloudLiveSession } from '../js/cloud-live-session';
import { CloudPlugin } from '../js/filesystem-plugins/plugins/cloud-plugin';
import {
    cloudPluginCatchUpMethods,
    createGlyphCatchUpProjections
} from '../js/filesystem-plugins/plugins/cloud-plugin-catch-up';
import { pluginRegistry } from '../js/filesystem-plugins/registry';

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

describe('Cycle 45 cloud-collab audit fixes', () => {
    const originalOnLineDescriptor = Object.getOwnPropertyDescriptor(
        window.navigator,
        'onLine'
    );

    const originalFetch = global.fetch;

    afterEach(() => {
        delete window.__collabTrace;
        resetGlyphLogCursors();
        global.fetch = originalFetch;
        if (originalOnLineDescriptor) {
            Object.defineProperty(
                window.navigator,
                'onLine',
                originalOnLineDescriptor
            );
        }
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    test('CO-1: pipelined prior_refused after validator_unavailable does not permanently halt the document', () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-co1',
            websiteBaseUrl: 'https://example.test',
            documentId: 'glyph:a'
        });
        const ws = makeFakeWs(WebSocket.OPEN);
        adapter._ws = ws;
        adapter._bridge = {
            markDocumentBroken: jest.fn()
        };
        adapter._hasSynced = true;

        adapter._handleMessage(
            JSON.stringify({
                type: 'error',
                code: 'validator_unavailable',
                message: 'validator busy',
                seq: 1
            })
        );
        expect(ws.close).toHaveBeenCalledWith(4000, 'server-busy');
        expect(adapter.outboundQueueState.kind).not.toBe('halted');

        // Pipelined prior_refused already buffered on the same socket before onclose.
        adapter._handleMessage(
            JSON.stringify({
                type: 'error',
                code: 'prior_refused',
                message: 'prior row refused',
                seq: 2,
                refusedSeq: 1
            })
        );

        expect(adapter.outboundQueueState.kind).not.toBe('halted');
        expect(adapter._bridge.markDocumentBroken).not.toHaveBeenCalled();
        expect(ws.close).toHaveBeenCalledWith(
            4000,
            'resend-after-transient-refusal'
        );
    });

    test('CO-2: markSignedOut / markAccessRevoked stop liveness & abort connect; resumeAfterSignIn restores open synced socket or reconnects unsynced socket', () => {
        jest.useFakeTimers();
        const statuses = [];
        const adapter = new CloudAdapter({
            assetId: 'asset-co2',
            websiteBaseUrl: 'https://example.test',
            documentId: 'font-core',
            onConnectionStatus: (status, detail) =>
                statuses.push({ status, detail })
        });
        const ws = makeFakeWs(WebSocket.OPEN);
        adapter._ws = ws;
        adapter._hasSynced = true;
        adapter._lastInboundMessageAt = Date.now() - 120_000;
        adapter._connectAbortController = new AbortController();
        const abortSignal = adapter._connectAbortController.signal;
        adapter._startLiveness();
        expect(adapter._livenessTimer).not.toBeNull();

        adapter.markSignedOut();
        expect(adapter._livenessTimer).toBeNull();
        expect(abortSignal.aborted).toBe(true);
        expect(adapter.connectionLifecycleState.kind).toBe('stopped');

        // Advancing timers must not fire liveness pings or overwrite error status.
        jest.advanceTimersByTime(120_000);
        expect(ws.send).not.toHaveBeenCalled();
        expect(adapter.status).toBe('error');

        // Sign back in while ws is still OPEN and synced -> restores live connected state.
        adapter.resumeAfterSignIn();
        expect(adapter.connectionLifecycleState.kind).toBe('live');
        expect(adapter.status).toBe('connected');
        expect(adapter._livenessTimer).not.toBeNull();

        // Now test unsynced open socket: resumeAfterSignIn tears down and schedules reconnect.
        adapter.markSignedOut();
        adapter._hasSynced = false;
        adapter.resumeAfterSignIn();
        expect(ws.close).toHaveBeenCalledWith(4000, 'resume-after-sign-in');
        expect(adapter.connectionLifecycleState.kind).toBe('reconnecting');

        // markAccessRevoked also stops liveness and aborts connect controller.
        adapter._ws = makeFakeWs(WebSocket.OPEN);
        adapter._connectAbortController = new AbortController();
        const revokeSignal = adapter._connectAbortController.signal;
        adapter._startLiveness();
        adapter.markAccessRevoked('Revoked');
        expect(adapter._livenessTimer).toBeNull();
        expect(revokeSignal.aborted).toBe(true);
        adapter.disconnect();
    });

    test('CO-3: _scheduleReconnect and _reconnectDirectConnection set status disconnected when browser is offline', async () => {
        Object.defineProperty(window.navigator, 'onLine', {
            configurable: true,
            get: () => false
        });
        const statuses = [];
        const adapter = new CloudAdapter({
            assetId: 'asset-co3',
            websiteBaseUrl: 'https://example.test',
            documentId: 'font-core',
            onConnectionStatus: (status, detail) =>
                statuses.push({ status, detail })
        });
        adapter._directConnection = {
            token: makeJwt(),
            roomUrl: 'wss://rooms.example.test'
        };

        adapter._scheduleReconnect();
        expect(adapter.connectionLifecycleState.kind).toBe('disconnected');
        expect(adapter.status).toBe('disconnected');
        expect(statuses[statuses.length - 1]).toEqual({
            status: 'disconnected',
            detail: 'Browser is offline'
        });

        adapter._transitionLifecycle({ kind: 'connecting', generation: 1 });
        await adapter._reconnectDirectConnection();
        expect(adapter.connectionLifecycleState.kind).toBe('disconnected');
        expect(adapter.status).toBe('disconnected');
        adapter.disconnect();
    });

    test('FG-1: forceBody preserves expectedRevision, bypasses glyphHasCatchUpRevision pre-skip, and requires reachedTail to settle as current', async () => {
        const fetchMock = jest.fn().mockResolvedValue({
            ok: false,
            status: 503,
            headers: { get: () => null },
            json: async () => ({ code: 'tail_full', retryable: true }),
            text: async () =>
                JSON.stringify({ code: 'tail_full', retryable: true })
        });
        global.fetch = fetchMock;

        const bridge = {
            hasResidentGlyphDocument: jest.fn(() => true),
            glyphHasCatchUpRevision: jest.fn(() => true),
            getDocumentResidencyToken: jest.fn(() => ({})),
            noteGlyphRevisionFetched: jest.fn(),
            noteGlyphCatchUpInFlight: jest.fn(),
            noteGlyphCatchUpPending: jest.fn(),
            listGlyphRevisionTokens: jest.fn(() => [
                { glyphId: 'g1', revision: 'rev-1' }
            ]),
            catalogGlyphIsInModel: jest.fn(() => true),
            hasSparseWorkingSet: jest.fn(() => false)
        };

        // catchUpCloudDocument with forceBody: true must NOT pre-skip even when glyphHasCatchUpRevision is true.
        await expect(
            catchUpCloudDocument({
                bridge,
                token: makeJwt(),
                roomUrl: 'https://rooms.example.test',
                websiteBaseUrl: 'https://example.test',
                assetId: 'asset-fg1',
                documentId: 'glyph:g1',
                expectedRevision: 'rev-1',
                forceBody: true,
                maxAttempts: 1
            })
        ).rejects.toThrow(/503/);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // _enqueueGlyphCatchUp keeps expectedRevision and passes forceBody: true.
        const states = new Map();
        const projections = createGlyphCatchUpProjections(states);
        projections.forceBody.add('g1');
        const catchUpDocuments = jest.fn(async () => []);
        const host = {
            _liveSession: {
                hasSyncedLiveDocument: () => false,
                catchUpDocuments
            },
            _activeAssetId: 'asset-fg1',
            _activeAssetSizeBridge: bridge,
            _seenGlyphRevisions: new Map(),
            _glyphRevisionSnapshotReady: true,
            _glyphCatchUpStates: states,
            _glyphCatchUpInFlight: projections.inFlight,
            _glyphCatchUpAgain: projections.again,
            _glyphCatchUpForceBody: projections.forceBody,
            _glyphCatchUpAttempts: projections.attempts,
            _glyphCatchUpRetryIds: projections.retryIds,
            _glyphCatchUpRetryTimer: null,
            _scheduleResidentClosureHydration: jest.fn(),
            _scheduleGlyphCatchUpRetry: jest.fn(),
            _updateConnectionStatus: jest.fn()
        };

        cloudPluginCatchUpMethods._enqueueGlyphCatchUp.call(host, ['g1'], {
            includeUnloaded: true
        });
        expect(catchUpDocuments).toHaveBeenCalledWith(
            [
                {
                    documentId: 'glyph:g1',
                    expectedRevision: 'rev-1',
                    forceBody: true
                }
            ],
            { includeLiveDocuments: true }
        );

        // _settleOneGlyphCatchUp must NOT treat forceBody target as current when not in reachedTail (even without expectedRevision).
        const retryIds = [];
        cloudPluginCatchUpMethods._settleOneGlyphCatchUp.call(
            host,
            bridge,
            { documentId: 'glyph:g1', forceBody: true },
            new Set(),
            retryIds
        );
        expect(bridge.noteGlyphRevisionFetched).not.toHaveBeenCalled();
        expect(retryIds).toContain('g1');
    });

    test('FG-4(2): _markCatchUpTerminal and _scheduleCatchUpRetryState atomically update _glyphCatchUpStates', () => {
        const states = new Map();
        const projections = createGlyphCatchUpProjections(states);
        projections.inFlight.add('glyph:g1');
        projections.again.add('glyph:g1');
        projections.forceBody.add('g1');
        projections.attempts.set('glyph:g1', 2);

        const bridge = {
            noteGlyphCatchUpInFlight: jest.fn(),
            noteGlyphCatchUpPending: jest.fn(),
            markDocumentBroken: jest.fn()
        };
        const host = {
            _activeAssetId: 'asset-fg4',
            _glyphCatchUpStates: states,
            _glyphCatchUpInFlight: projections.inFlight,
            _glyphCatchUpAgain: projections.again,
            _glyphCatchUpForceBody: projections.forceBody,
            _glyphCatchUpAttempts: projections.attempts,
            _glyphCatchUpRetryIds: projections.retryIds,
            _updateConnectionStatus: jest.fn()
        };

        cloudPluginCatchUpMethods._scheduleCatchUpRetryState.call(
            host,
            bridge,
            'glyph:g1',
            3,
            { forceBody: true }
        );
        expect(states.get('glyph:g1')).toEqual({
            kind: 'pending-retry',
            attempts: 3,
            forceBody: true,
            queuedForRetry: false
        });
        expect(projections.inFlight.has('glyph:g1')).toBe(false);
        expect(projections.again.has('glyph:g1')).toBe(false);

        const err = new Error('broken');
        const retryIds = ['g1'];
        cloudPluginCatchUpMethods._markCatchUpTerminal.call(
            host,
            bridge,
            'glyph:g1',
            err,
            retryIds
        );
        expect(states.get('glyph:g1')).toEqual({
            kind: 'terminal',
            error: err
        });
        expect(retryIds).toEqual([]);
        expect(projections.forceBody.has('g1')).toBe(false);
        expect(projections.attempts.has('glyph:g1')).toBe(false);
        expect(bridge.markDocumentBroken).toHaveBeenCalledWith('glyph:g1', err);
    });

    test('FG-2: CloudLiveSession.getRetainedGlyphIds collects WAL, outbox, awaiting-state, and live/draining/connecting glyph ids', () => {
        const session = new CloudLiveSession({
            assetId: 'asset-fg2',
            websiteBaseUrl: 'https://example.test',
            token: makeJwt(),
            roomUrl: 'wss://rooms.example.test',
            bridge: {}
        });

        session._wal._records.set('asset-fg2:glyph:g-wal:tx1', {
            assetId: 'asset-fg2',
            documentId: 'glyph:g-wal',
            clientTransactionId: 'tx1',
            updateBytes: new Uint8Array([1, 2]),
            state: 'applied',
            attempts: 0,
            createdAt: 1
        });
        session._wal._records.set('asset-fg2:font-core:tx2', {
            assetId: 'asset-fg2',
            documentId: 'font-core',
            clientTransactionId: 'tx2',
            updateBytes: new Uint8Array([1, 2]),
            state: 'applied',
            attempts: 0,
            createdAt: 2
        });
        session._walRowsAwaitingState.set('glyph:g-await', [
            { clientTransactionId: 'tx3' }
        ]);
        const outbox = session._httpOutbox('glyph:g-http');
        outbox.packets.push({ clientTransactionId: 'tx4' });
        session._transportStates.set('glyph:g-sock', {
            kind: 'socket',
            adapter: { disconnect: jest.fn() }
        });
        session._transportStates.set('glyph:g-drain', {
            kind: 'draining',
            adapter: { disconnect: jest.fn() },
            unsubscribe: () => {},
            timer: null,
            pendingCheckTimer: null
        });
        session._transportStates.set('glyph:g-conn', {
            kind: 'connecting',
            adapter: null,
            connectPromise: null,
            attempt: 1,
            retryTimer: null
        });

        const retained = new Set(session.getRetainedGlyphIds());
        expect(retained).toEqual(
            new Set([
                'g-wal',
                'g-await',
                'g-http',
                'g-sock',
                'g-drain',
                'g-conn'
            ])
        );
        session.disconnect();
    });

    test('FG-3: _refreshCredentialsOnce short-circuits when staleToken differs from a reusable current token', async () => {
        const oldToken = makeJwt(300);
        const freshToken = makeJwt(600);
        const refreshCredentials = jest.fn(async () => ({
            token: freshToken,
            roomUrl: 'wss://rooms.example.test'
        }));
        const session = new CloudLiveSession({
            assetId: 'asset-fg3',
            websiteBaseUrl: 'https://example.test',
            token: oldToken,
            roomUrl: 'wss://rooms.example.test',
            bridge: {},
            refreshCredentials
        });

        // First call actually refreshes because current token === staleToken.
        const first = await session._refreshCredentialsOnce({
            force: true,
            staleToken: oldToken
        });
        expect(first).toBe(true);
        expect(refreshCredentials).toHaveBeenCalledTimes(1);

        // Second call carrying the same staleToken short-circuits without hitting the website.
        const second = await session._refreshCredentialsOnce({
            force: true,
            staleToken: oldToken
        });
        expect(second).toBe(true);
        expect(refreshCredentials).toHaveBeenCalledTimes(1);
        session.disconnect();
    });

    test('FG-4(1) / CO-4: _haltHttpOutbox cancels any armed retry-waiting timer via _transitionHttpOutboxPhase', () => {
        jest.useFakeTimers();
        const session = new CloudLiveSession({
            assetId: 'asset-co4',
            websiteBaseUrl: 'https://example.test',
            token: makeJwt(),
            roomUrl: 'wss://rooms.example.test',
            bridge: { markDocumentBroken: jest.fn() }
        });
        const outbox = session._httpOutbox('glyph:g1');
        const fired = jest.fn();
        const timer = session._scheduleTimer(fired, 5_000);
        session._transitionHttpOutboxPhase(outbox, {
            kind: 'retry-waiting',
            attempts: 1,
            refreshed: false,
            lastRefreshedToken: null,
            timer
        });
        expect(outbox.phase.kind).toBe('retry-waiting');
        expect(outbox.retryTimer).toBe(timer);

        const haltErr = new Error('packet refused');
        session._haltHttpOutbox('glyph:g1', outbox, haltErr);
        expect(outbox.phase.kind).toBe('halted');
        expect(outbox.halted).toBe(haltErr);
        expect(outbox.retryTimer).toBeNull();

        jest.advanceTimersByTime(10_000);
        expect(fired).not.toHaveBeenCalled();
        session.disconnect();
    });

    test('CO-5: CloudPlugin consolidates per-asset connection state and clears all fields on handleDeletedAsset', () => {
        const plugin = new CloudPlugin();
        const assetId = 'asset-co5';
        const memoryPlugin = { getId: () => 'memory' };
        jest.spyOn(pluginRegistry, 'get').mockReturnValue(memoryPlugin);
        window.fontManager = {
            currentFont: {
                name: 'TestFont',
                sourcePlugin: { getId: () => 'cloud' },
                path: `/cloud/${assetId}`
            },
            updateFontDisplay: jest.fn(),
            updateDirtyIndicator: jest.fn()
        };
        plugin._activeAssetId = assetId;
        jest.spyOn(plugin, 'getCurrentAssetIdForSharing').mockReturnValue(
            assetId
        );
        plugin._updateConnectionStatus(assetId, 'connected', 'ok');
        plugin._updatePendingSyncCount(assetId, 3);
        plugin._updateTransferActivity(assetId, 'sending');

        expect(plugin.getAssetConnectionStatus(assetId)).toBe('connected');
        expect(plugin.getAssetConnectionDetail(assetId)).toBe('ok');
        expect(plugin.getAssetPendingSyncCount(assetId)).toBe(3);
        expect(plugin.getAssetTransferActivity(assetId)).toBe('sending');
        expect(plugin.getConnectionTrace(assetId).length).toBeGreaterThan(0);

        plugin.handleDeletedAsset(assetId, 'Cloud asset was deleted', {
            suppressAlert: true
        });
        expect(plugin.getAssetConnectionStatus(assetId)).toBe('disconnected');
        expect(plugin.getAssetConnectionDetail(assetId)).toBeUndefined();
        expect(plugin.getAssetPendingSyncCount(assetId)).toBe(0);
        expect(plugin.getAssetTransferActivity(assetId)).toBe('idle');
        expect(plugin.getConnectionTrace(assetId)).toEqual([]);
        expect(plugin.hasConnectionProblem(assetId)).toBe(false);
    });

    test('SY-2: documentIsLoaded and glyphLogCursors prefer hasDocumentInstance / getDocumentResidencyToken without waking getDocumentInstance', () => {
        const token = {};
        const bridge = {
            hasDocumentInstance: jest.fn((id) => id === 'glyph:g1'),
            getDocumentResidencyToken: jest.fn((id) =>
                id === 'glyph:g1' ? token : null
            ),
            getDocumentInstance: jest.fn(() => {
                throw new Error('should not wake Y.Doc');
            })
        };

        expect(documentIsLoaded(bridge, 'glyph:g1')).toBe(true);
        expect(documentIsLoaded(bridge, 'glyph:g2')).toBe(false);
        expect(bridge.getDocumentInstance).not.toHaveBeenCalled();

        rememberLoadedDocumentLogCursor(bridge, 'glyph:g1', 42, 'test');
        expect(loadedDocumentLogCursor(bridge, 'glyph:g1')).toBe(42);
        expect(loadedDocumentLogCursor(bridge, 'glyph:g2')).toBe(0);
        expect(bridge.getDocumentInstance).not.toHaveBeenCalled();
    });

    test('LWW live-socket sync: _finishInitialSyncAfterPages clears awaited revision for glyph sockets', () => {
        const noteGlyphRevisionFetched = jest.fn();
        const bridge = {
            noteGlyphRevisionFetched,
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn()
        };
        const glyphAdapter = new CloudAdapter({
            assetId: 'asset-lww',
            websiteBaseUrl: 'https://example.test',
            documentId: 'glyph:ddaa967a-9f33-4f40-a2a6-230ed96a41ad'
        });
        glyphAdapter._bridge = bridge;
        glyphAdapter._ws = makeFakeWs(WebSocket.OPEN);

        glyphAdapter._finishInitialSyncAfterPages(new Uint8Array());
        expect(noteGlyphRevisionFetched).toHaveBeenCalledTimes(1);
        expect(noteGlyphRevisionFetched).toHaveBeenCalledWith(
            'ddaa967a-9f33-4f40-a2a6-230ed96a41ad'
        );
        glyphAdapter.disconnect();

        // Non-glyph sockets must not call noteGlyphRevisionFetched.
        noteGlyphRevisionFetched.mockClear();
        const coreAdapter = new CloudAdapter({
            assetId: 'asset-lww',
            websiteBaseUrl: 'https://example.test',
            documentId: 'font-core'
        });
        coreAdapter._bridge = bridge;
        coreAdapter._ws = makeFakeWs(WebSocket.OPEN);
        coreAdapter._finishInitialSyncAfterPages(new Uint8Array());
        expect(noteGlyphRevisionFetched).not.toHaveBeenCalled();
        coreAdapter.disconnect();
    });
});
