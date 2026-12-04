/**
 * Cycle 52 audit regression tests (CO-1..CO-6, FG-1..FG-3).
 */
import * as Y from 'yjs';
import { CloudAdapter } from '../js/cloud-adapter';
import { CloudLiveSession } from '../js/cloud-live-session';
import { createMicrotaskRevisionLookup } from '../js/cloud-adapter-support';
import { CloudPlugin } from '../js/filesystem-plugins/plugins/cloud-plugin';
import { CloudDurableWal } from '../js/cloud-durable-wal';

function makeMockWebSocket() {
    return {
        readyState: 1,
        send: jest.fn(),
        close: jest.fn()
    };
}

function makeJwt(role = 'editor', expOffsetSec = 3600) {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString(
        'base64url'
    );
    const payload = Buffer.from(
        JSON.stringify({
            role,
            exp: Math.floor(Date.now() / 1000) + expOffsetSec
        })
    ).toString('base64url');
    return `${header}.${payload}.sig`;
}

describe('Cycle 52 cloud/collab audit fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('CO-1: pipelined prior_refused after Write access requires owner or editor role stays read-only-kept and does not mark document broken', () => {
        const markDocumentBroken = jest.fn();
        const bridge = {
            markDocumentBroken,
            applyRemoteUpdate: jest.fn(() => true),
            onLocalUpdate: jest.fn(() => () => {})
        };
        const wal = new CloudDurableWal();
        const adapter = new CloudAdapter({
            assetId: 'asset-co1',
            documentId: 'font-core',
            wal
        });
        adapter._bridge = bridge;
        adapter._ws = makeMockWebSocket();
        adapter._clientId = 'client-1';
        adapter._initialSyncState = { kind: 'synced' };

        adapter._handleMessage(
            JSON.stringify({
                type: 'error',
                code: 'Forbidden',
                message: 'Write access requires owner or editor role',
                seq: 1
            })
        );
        expect(adapter.outboundQueueState.kind).toBe('read-only-kept');
        expect(markDocumentBroken).not.toHaveBeenCalled();

        // Pipelined follow-up frame on the same socket must NOT escalate to halted/broken.
        adapter._handleMessage(
            JSON.stringify({
                type: 'error',
                code: 'prior_refused',
                message: 'An earlier update was refused',
                seq: 2,
                refusedSeq: 1
            })
        );
        expect(adapter.outboundQueueState.kind).toBe('read-only-kept');
        expect(markDocumentBroken).not.toHaveBeenCalled();

        wal.close();
    });

    test('CO-1: second pipelined prior_refused while already halted does not re-fail the document', () => {
        const markDocumentBroken = jest.fn();
        const adapter = new CloudAdapter({
            assetId: 'asset-co1-halted',
            documentId: 'font-core',
            wal: new CloudDurableWal()
        });
        adapter._bridge = { markDocumentBroken };
        adapter._ws = makeMockWebSocket();
        adapter._clientId = 'client-1';

        adapter._handleMessage(
            JSON.stringify({
                type: 'error',
                code: 'clock_gap',
                message: 'Clock gap',
                seq: 1
            })
        );
        expect(adapter.outboundQueueState.kind).toBe('halted');
        expect(markDocumentBroken).toHaveBeenCalledTimes(1);

        adapter._handleMessage(
            JSON.stringify({
                type: 'error',
                code: 'prior_refused',
                message: 'Prior refused',
                seq: 2,
                refusedSeq: 1
            })
        );
        expect(markDocumentBroken).toHaveBeenCalledTimes(1);
    });

    test('CO-2: _sendWireUpdateFrame and _handleConnectFailure are wired on CloudAdapter', () => {
        const adapter = new CloudAdapter({
            assetId: 'asset-co2',
            documentId: 'font-core',
            wal: new CloudDurableWal()
        });
        expect(typeof adapter._sendWireUpdateFrame).toBe('function');
        expect(typeof adapter._handleConnectFailure).toBe('function');
    });

    test('CO-4: CloudPlugin._startTrackingActiveAssetSize registers all listeners in _activeAssetDisposers and detaches all on stop', () => {
        const addedWindowEvents = [];
        const removedWindowEvents = [];
        jest.spyOn(window, 'addEventListener').mockImplementation((ev, cb) => {
            addedWindowEvents.push([ev, cb]);
        });
        jest.spyOn(window, 'removeEventListener').mockImplementation(
            (ev, cb) => {
                removedWindowEvents.push([ev, cb]);
            }
        );
        const offCommitted = jest.fn();
        const offCoreHydrated = jest.fn();
        const unsubFeed = jest.fn();
        const bridge = {
            onCommittedChange: jest.fn(),
            offCommittedChange: offCommitted,
            onCoreHydrated: jest.fn(),
            offCoreHydrated,
            onGlyphRevisionFeed: jest.fn(() => unsubFeed),
            clearGlyphCatchUps: jest.fn(),
            getEstimatedLiveEncodedBytes: jest.fn(() => 0),
            listGlyphRevisionTokens: jest.fn(() => [])
        };
        const plugin = new CloudPlugin({
            websiteBaseUrl: 'https://example.test'
        });
        addedWindowEvents.length = 0;
        plugin._startTrackingActiveAssetSize('asset-co4', bridge);
        expect(bridge.onCommittedChange).toHaveBeenCalledTimes(4);
        expect(bridge.onCoreHydrated).toHaveBeenCalledTimes(1);
        expect(bridge.onGlyphRevisionFeed).toHaveBeenCalledTimes(1);
        expect(addedWindowEvents.map(([ev]) => ev)).toEqual([
            'cloud-catalog-resident-closure',
            'online'
        ]);

        plugin._stopTrackingActiveAssetSize();
        expect(offCommitted).toHaveBeenCalledTimes(4);
        expect(offCoreHydrated).toHaveBeenCalledTimes(1);
        expect(unsubFeed).toHaveBeenCalledTimes(1);
        expect(removedWindowEvents).toEqual(addedWindowEvents);
    });

    test('CO-5: createMicrotaskRevisionLookup uses O(1) getGlyphRevisionToken without calling listGlyphRevisionTokens', () => {
        const listGlyphRevisionTokens = jest.fn(() => [
            { glyphId: 'g1', revision: 'rev-1' }
        ]);
        const getGlyphRevisionToken = jest.fn((id) =>
            id === 'g1' ? 'rev-fast' : undefined
        );
        const lookup = createMicrotaskRevisionLookup({
            listGlyphRevisionTokens,
            getGlyphRevisionToken
        });
        expect(lookup('g1')).toBe('rev-fast');
        expect(lookup('g2')).toBeUndefined();
        expect(getGlyphRevisionToken).toHaveBeenCalledTimes(2);
        expect(listGlyphRevisionTokens).not.toHaveBeenCalled();

        // Fallback when getGlyphRevisionToken is absent.
        const fallbackLookup = createMicrotaskRevisionLookup({
            listGlyphRevisionTokens
        });
        expect(fallbackLookup('g1')).toBe('rev-1');
        expect(listGlyphRevisionTokens).toHaveBeenCalledTimes(1);
    });

    test('FG-1: clearCatchUpAttemptsAndForceBody clears stale catch-up state on satisfied skips and live committed change', () => {
        const noteGlyphRevisionFetched = jest.fn();
        const doc = new Y.Doc();
        doc.getMap('glyphSync').set('revision', 'rev-live');
        const bridge = {
            noteGlyphRevisionFetched,
            getDocumentInstance: jest.fn(() => doc),
            glyphHasCatchUpRevision: jest.fn(() => true),
            isDeletedGlyphDocument: jest.fn((id) => id === 'glyph:del'),
            hasResidentGlyphDocument: jest.fn(() => false),
            isEmptyGlyphDocument: jest.fn(() => true),
            listGlyphRevisionTokens: jest.fn(() => [
                { glyphId: 'live1', revision: 'rev-live' },
                { glyphId: 'del', revision: 'rev-del' },
                { glyphId: 'hasrev', revision: 'rev-ok' }
            ]),
            getGlyphRevisionToken: jest.fn((id) => {
                if (id === 'live1') return 'rev-live';
                if (id === 'del') return 'rev-del';
                if (id === 'hasrev') return 'rev-ok';
                return undefined;
            })
        };
        const plugin = new CloudPlugin({
            websiteBaseUrl: 'https://example.test'
        });
        plugin._activeAssetSizeBridge = bridge;
        plugin._liveSession = {
            hasSyncedLiveDocument: jest.fn((id) => id === 'glyph:live1')
        };

        // Seed stale attempts + forceBody for all three glyphs.
        for (const id of ['glyph:live1', 'glyph:del', 'glyph:hasrev']) {
            plugin._glyphCatchUpStates.set(id, {
                kind: 'pending-retry',
                attempts: 3,
                forceBody: true,
                queuedForRetry: false
            });
        }

        // 1. Committed change on synced live glyph clears state.
        plugin._syncGlyphCatchUpFromCommittedChange([], {
            origin: 'remote',
            documentId: 'glyph:live1'
        });
        expect(plugin.getGlyphCatchUpState('glyph:live1')).toBeUndefined();

        // 2. Deleted skip clears state AND preserves CT-223 ({ applied: false }).
        plugin._enqueueGlyphCatchUp(['del'], { includeUnloaded: true });
        expect(noteGlyphRevisionFetched).toHaveBeenCalledWith(
            'del',
            'rev-del',
            { applied: false }
        );
        expect(plugin.getGlyphCatchUpState('glyph:del')).toBeUndefined();

        // 3. Live socket skip clears state.
        plugin._glyphCatchUpStates.set('glyph:live1', {
            kind: 'pending-retry',
            attempts: 2,
            forceBody: true,
            queuedForRetry: false
        });
        plugin._enqueueGlyphCatchUp(['live1'], { includeUnloaded: true });
        expect(plugin.getGlyphCatchUpState('glyph:live1')).toBeUndefined();

        // 4. Has-revision skip clears state (when forceBody is false).
        plugin._glyphCatchUpStates.set('glyph:hasrev', {
            kind: 'pending-retry',
            attempts: 4,
            forceBody: false,
            queuedForRetry: false
        });
        plugin._enqueueGlyphCatchUp(['hasrev'], { includeUnloaded: true });
        expect(plugin.getGlyphCatchUpState('glyph:hasrev')).toBeUndefined();
    });

    test('FG-2: _stopForAccessLoss resets sync/socket state and resumeAfterSignIn transitions open synced socket to live', () => {
        const wal = new CloudDurableWal();
        const adapter = new CloudAdapter({
            assetId: 'asset-fg2',
            documentId: 'font-core',
            wal
        });
        const ws = makeMockWebSocket();
        adapter._ws = ws;
        adapter._clientId = 'c1';
        adapter._bootstrappedRoomState = true;
        adapter._lastInboundMessageAt = 12345;
        adapter._initialSyncState = { kind: 'synced' };
        adapter._lifecycleState = { kind: 'live', generation: 1 };

        adapter.markSignedOut();
        expect(adapter._bootstrappedRoomState).toBe(false);
        expect(adapter._lastInboundMessageAt).toBe(0);
        expect(adapter.initialSyncState.kind).toBe('idle');
        expect(adapter.workerRebaselineState.needsVisibleRebaseline).toBe(true);
        expect(adapter.connectionLifecycleState.kind).toBe('stopped');

        // Simulate open synced socket when resuming after sign-in.
        const openWs = makeMockWebSocket();
        adapter._ws = openWs;
        adapter._initialSyncState = { kind: 'synced' };
        adapter.resumeAfterSignIn();
        expect(adapter.connectionLifecycleState.kind).toBe('live');

        adapter.disconnect();
        wal.close();
    });

    test('FG-3: CloudLiveSession._fetchFreshCredentials updates direct token on all adapters', async () => {
        const oldToken = makeJwt('editor');
        const newToken = makeJwt('editor');
        const bridge = {
            onLocalUpdate: jest.fn(() => () => {}),
            offLocalUpdate: jest.fn()
        };
        const session = new CloudLiveSession({
            assetId: 'asset-fg3',
            websiteBaseUrl: 'https://example.test',
            token: oldToken,
            roomUrl: 'https://rooms.example.test',
            bridge,
            refreshCredentials: jest.fn(async () => ({
                token: newToken,
                roomUrl: 'https://rooms.example.test'
            }))
        });
        const adapter = new CloudAdapter({
            assetId: 'asset-fg3',
            documentId: 'font-core',
            wal: session._wal
        });
        adapter._directConnection = {
            token: oldToken,
            roomUrl: 'wss://rooms.example.test'
        };
        session._transportStates.set('font-core', {
            kind: 'socket',
            adapter
        });

        const ok = await session._fetchFreshCredentials();
        expect(ok).toBe(true);
        expect(adapter._directConnection.token).toBe(newToken);

        session.disconnect();
    });
});
