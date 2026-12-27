const { CloudAdapter } = require('../js/cloud-adapter');
const { reconnectAfterTimeout } = require('../js/cloud-adapter-timeouts');
const { CloudDurableWal } = require('../js/cloud-durable-wal');
const { CloudLiveSession } = require('../js/cloud-live-session');
const { WindowSync } = require('../js/window-sync');
const {
    cloudPluginCatchUpMethods
} = require('../js/filesystem-plugins/plugins/cloud-plugin-catch-up');

function makeToken(expMs) {
    const payload = Buffer.from(
        JSON.stringify({ role: 'editor', exp: expMs })
    ).toString('base64url');
    return `hdr.${payload}.sig`;
}

describe('Mega-Round 8 cloud collab audit fixes', () => {
    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
        delete window.patchSyncEngine;
        delete window.windowSync;
        delete window.windowRole;
        delete window.fontManager;
        delete window.glyphCanvas;
        delete window.cloudPlugin;
    });

    test('Item 1: _glyphRevisionRequestInFlight resets on offline/online and timeout reconnects so future revision requests are not suppressed', () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            documentId: 'font-core'
        });
        const sent = [];
        const ws1 = {
            readyState: 1,
            send: (data) => sent.push(JSON.parse(data)),
            close: jest.fn()
        };
        adapter._ws = ws1;
        adapter._requestGlyphRevisions();
        expect(adapter._glyphRevisionFeedState.requestInFlight).toBe(true);
        expect(sent).toHaveLength(1);

        // Simulate browser offline (nulls _ws before close, bypassing ws.onclose).
        adapter._handleBrowserOffline();
        expect(adapter._glyphRevisionFeedState.requestInFlight).toBe(false);

        // Reconnect socket and request again — must send!
        const ws2 = {
            readyState: 1,
            send: (data) => sent.push(JSON.parse(data)),
            close: jest.fn()
        };
        adapter._ws = ws2;
        adapter._requestGlyphRevisions();
        expect(adapter._glyphRevisionFeedState.requestInFlight).toBe(true);
        expect(sent).toHaveLength(2);

        // Simulate timeout reconnect (also nulls _ws before close).
        reconnectAfterTimeout(adapter, {
            reason: 'liveness-timeout',
            detail: 'Cloud connection timed out',
            clearAuth: true,
            clearInitialSync: true,
            clearOutboundAck: true
        });
        expect(adapter._glyphRevisionFeedState.requestInFlight).toBe(false);
        adapter.disconnect();
    });

    test('Item 2: remote font-core commit coalesces catch-up targets into a single enqueue without poisoning _glyphCatchUpAgain', () => {
        const pendingNotes = [];
        const catchUpCalls = [];
        const bridge = {
            listGlyphRevisionTokens: () => [
                { glyphId: 'g1', revision: 'rev-2' }
            ],
            glyphHasCatchUpRevision: () => false,
            hasResidentGlyphDocument: (docId) => docId === 'glyph:g1',
            glyphDocumentIdForName: (name) =>
                name === 'A' ? 'glyph:g1' : null,
            glyphNameForId: (id) => (id === 'g1' ? 'A' : id),
            hasSparseWorkingSet: () => false,
            listLiveCatalogGlyphIds: () => ['g1'],
            noteGlyphCatchUpInFlight: jest.fn(),
            noteGlyphCatchUpPending: (docId, pending) => {
                pendingNotes.push({ docId, pending });
            }
        };
        window.fontManager = { getActiveEditorGlyphName: () => 'A' };
        const host = Object.assign(
            {
                _activeAssetId: 'asset-1',
                _activeAssetSizeBridge: bridge,
                _liveSession: {
                    hasSyncedLiveDocument: () => false,
                    catchUpDocuments: (targets) => {
                        catchUpCalls.push(targets);
                        return new Promise(() => {});
                    }
                },
                _seenGlyphRevisions: new Map([['g1', 'rev-1']]),
                _glyphRevisionSnapshotReady: true,
                _glyphCatchUpStates: new Map(),
                _glyphCatchUpInFlight: new Set(),
                _glyphCatchUpAgain: new Set(),
                _glyphCatchUpAttempts: new Map(),
                _glyphCatchUpRetryIds: new Set(),
                _glyphCatchUpRetryTimer: null,
                _glyphCatchUpForceBody: new Set()
            },
            cloudPluginCatchUpMethods
        );

        host._syncGlyphCatchUpFromCommittedChange(
            [{ path: 'glyphRevisions.g1' }],
            { origin: 'remote', documentId: 'font-core' }
        );

        expect(catchUpCalls).toHaveLength(1);
        expect(catchUpCalls[0]).toEqual([
            { documentId: 'glyph:g1', expectedRevision: 'rev-2' }
        ]);
        expect(host._glyphCatchUpAgain.size).toBe(0);
        expect(pendingNotes).toEqual([]);
    });

    test('Item 3: Access epoch is stale only affects the immediate reconnect, not subsequent unrelated closes', async () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            documentId: 'font-core',
            refreshCredentials: jest.fn(async () => ({
                token: makeToken(Date.now() + 60_000),
                roomUrl: 'wss://rooms.example.test'
            }))
        });
        adapter._directConnection = {
            // Never the refreshed token, even within the same millisecond.
            token: makeToken(Date.now() + 30_000),
            roomUrl: 'wss://rooms.example.test'
        };
        adapter._bridge = {};
        const connectSpy = jest
            .spyOn(adapter, '_connectWithCredentials')
            .mockResolvedValue(undefined);

        // Server reports stale access epoch.
        adapter._handleMessage(
            JSON.stringify({
                type: 'error',
                message: 'Access epoch is stale'
            })
        );
        expect(adapter.isStaleAccessPending).toBe(true);
        expect(adapter._lastServerError?.message).toBe('Access epoch is stale');

        // First reconnect consumes _staleAccessPending with force: true.
        await adapter._reconnectDirectConnection();
        expect(adapter._refreshCredentials).toHaveBeenLastCalledWith(
            expect.objectContaining({ force: true })
        );
        expect(adapter.isStaleAccessPending).toBe(false);

        // Subsequent unrelated close does NOT force refresh or zero backoff.
        adapter._lastClose = { code: 1006, reason: 'network-drop' };
        await adapter._reconnectDirectConnection();
        expect(adapter._refreshCredentials).toHaveBeenLastCalledWith({
            force: false
        });
        expect(connectSpy).toHaveBeenCalledTimes(2);
        adapter.disconnect();
    });

    test('Item 4: CloudDurableWal.acknowledgeMany removes records synchronously before async IDB delete finishes', async () => {
        const wal = new CloudDurableWal();
        let resolveDelete;
        const deletePromise = new Promise((resolve) => {
            resolveDelete = resolve;
        });
        wal._deleteKeysWithRetry = jest.fn(() => deletePromise);
        wal._putRowsWithRetry = jest.fn(async () => undefined);

        await wal.append({
            assetId: 'asset-1',
            documentId: 'glyph:g1',
            clientTransactionId: 'tx-1',
            updateBytes: new Uint8Array([1, 2, 3]),
            createdAt: 1,
            attempts: 0,
            state: 'applied'
        });
        expect(wal.pendingCount).toBe(1);

        const ackPromise = wal.acknowledgeMany('asset-1', 'glyph:g1', ['tx-1']);

        // Immediately (while IDB delete is still in flight), row must be gone from memory.
        expect(wal.pendingCount).toBe(0);
        expect(wal.recordsFor('glyph:g1')).toEqual([]);
        expect(wal.replayableRecords()).toEqual([]);
        expect(wal._deleteKeysWithRetry).toHaveBeenCalledWith([
            'asset-1:glyph:g1:tx-1'
        ]);

        resolveDelete();
        await ackPromise;
        wal.close();
    });

    test('Item 5: _writeHttpOutboxRow releases staged flag when promoting an existing staged WAL row', async () => {
        const bridge = {
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn()
        };
        const session = new CloudLiveSession({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://example.test',
            token: makeToken(Date.now() + 60_000),
            roomUrl: 'wss://rooms.example.test',
            bridge
        });
        session._wal._putRowsWithRetry = jest.fn(async () => undefined);
        session._wal._lifecycle.loaded = true;
        session._wal._transitionLifecycle({
            kind: 'ready',
            loaded: session._wal.isLoaded
        });
        session._transitionWalLoad({
            kind: 'loading',
            promise: Promise.resolve(),
            attempts: 0,
            retryTimer: null
        });

        const record = {
            assetId: 'asset-1',
            documentId: 'glyph:g1',
            clientTransactionId: 'tx-staged',
            updateBytes: new Uint8Array([1, 2]),
            collaborationMessage: {
                id: 'tx-staged',
                source: 'local',
                changes: []
            },
            createdAt: 1,
            attempts: 0,
            state: 'applied'
        };
        await session._wal.append(record);
        session._wal.holdStaged(record);
        expect(session._wal.isHeldStaged(record)).toBe(true);
        expect(session._wal.replayableRecords()).toEqual([]);

        const packet = {
            clientTransactionId: 'tx-staged',
            update: new Uint8Array([1, 2]),
            collaborationMessage: record.collaborationMessage,
            seq: null,
            partSeqs: null,
            walRecord: null,
            written: false
        };
        await session._writeHttpOutboxRow('glyph:g1', packet);

        expect(packet.written).toBe(true);
        expect(session._wal.isHeldStaged(record)).toBe(false);
        expect(session._wal.replayableRecords()).toHaveLength(1);
        session.disconnect();
    });

    test('Item 6: materializeError at tail clears _glyphCatchUpAgain; _scheduleGlyphCatchUpRetry without session does not strand pending flag', () => {
        const pendingNotes = [];
        const bridge = {
            hasResidentGlyphDocument: () => true,
            materializeResidentCatalogGlyph: () => {
                throw new Error('corrupt drawing');
            },
            glyphNameForId: () => 'A',
            markDocumentBroken: jest.fn(),
            noteGlyphCatchUpPending: (docId, pending) => {
                pendingNotes.push({ docId, pending });
            }
        };
        const host = Object.assign(
            {
                _activeAssetId: 'asset-1',
                _activeAssetSizeBridge: bridge,
                _liveSession: null,
                _glyphCatchUpStates: new Map(),
                _glyphCatchUpInFlight: new Set(),
                _glyphCatchUpAgain: new Set(['glyph:g1']),
                _glyphCatchUpAttempts: new Map([['glyph:g1', 2]]),
                _glyphCatchUpRetryIds: new Set(),
                _glyphCatchUpRetryTimer: null,
                _glyphCatchUpForceBody: new Set(['g1']),
                _updateConnectionStatus: jest.fn()
            },
            cloudPluginCatchUpMethods
        );

        const retryIds = [];
        host._settleOneGlyphCatchUp(
            bridge,
            { documentId: 'glyph:g1', expectedRevision: 'rev-1' },
            new Set(['glyph:g1']),
            retryIds
        );

        expect(host._glyphCatchUpStates.get('glyph:g1')?.kind).toBe('terminal');
        expect(bridge.markDocumentBroken).toHaveBeenCalledTimes(1);
        expect(pendingNotes).toContainEqual({
            docId: 'glyph:g1',
            pending: false
        });

        // _scheduleGlyphCatchUpRetry with null _liveSession must not mutate state.
        pendingNotes.length = 0;
        host._scheduleGlyphCatchUpRetry(['g2']);
        expect(host._glyphCatchUpRetryIds.size).toBe(0);
        expect(pendingNotes).toEqual([]);
    });

    test('Item 7: WindowSync._scheduleMissingWorkingGlyphHydration re-checks residency after 200ms and preserves names across rapid relays', () => {
        jest.useFakeTimers();
        window.windowRole = {
            isLinkedWindow: () => true,
            isMainWindow: () => false
        };
        const resident = new Set();
        const ensureSpy = jest.fn(async () => []);
        window.fontManager = { ensureSparseHydration: ensureSpy };
        const bridge = {
            windowId: 'linked-1',
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn(),
            hasResidentGlyphDocument: (docId) => resident.has(docId),
            getFontJsonSnapshot: () => ({
                glyphCatalog: {
                    g1: { glyphId: 'g1', name: 'A' },
                    g2: { glyphId: 'g2', name: 'B' }
                }
            })
        };
        const sync = new WindowSync(bridge, 'test-channel-m8');

        // First relay: g1 missing.
        sync._scheduleMissingWorkingGlyphHydration(['g1']);
        // 50ms later, second relay: g2 missing; g1's bytes arrive before 200ms!
        jest.advanceTimersByTime(50);
        resident.add('glyph:g1');
        sync._scheduleMissingWorkingGlyphHydration(['g2']);

        jest.advanceTimersByTime(200);
        expect(ensureSpy).toHaveBeenCalledTimes(1);
        // Only B is requested; A arrived in time and was skipped!
        expect(ensureSpy).toHaveBeenCalledWith({
            glyphNames: ['B'],
            purpose: 'ui'
        });

        sync.destroy();
    });

    test('Item 8: expired token + failed credential refresh schedules reconnect instead of opening socket with expired token', async () => {
        const expiredToken = makeToken(Date.now() - 60_000);
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            documentId: 'font-core',
            refreshCredentials: jest.fn(async () => {
                throw new Error('Cloud credential refresh failed');
            })
        });
        adapter._directConnection = {
            token: expiredToken,
            roomUrl: 'wss://rooms.example.test'
        };
        adapter._bridge = {};
        const connectSpy = jest
            .spyOn(adapter, '_connectWithCredentials')
            .mockResolvedValue(undefined);
        const scheduleSpy = jest
            .spyOn(adapter, '_scheduleReconnect')
            .mockImplementation(() => {});

        await adapter._reconnectDirectConnection();

        expect(connectSpy).not.toHaveBeenCalled();
        expect(scheduleSpy).toHaveBeenCalledTimes(1);
        expect(adapter._lastReconnectReason).toBe('credential-refresh-failed');
        adapter.disconnect();
    });
});
