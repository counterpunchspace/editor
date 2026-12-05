const Y = require('yjs');
const { CloudAdapter } = require('../js/cloud-adapter.ts');
const { CloudDurableWal, recordKey } = require('../js/cloud-durable-wal.ts');
const { CloudLiveSession } = require('../js/cloud-live-session.ts');
const { CLOUD_SIGNED_OUT_MESSAGE } = require('../js/cloud-adapter-support.ts');
const {
    catalogNameIndexCacheKeyFromEntries,
    catalogNameIndexFromEntries
} = require('../js/filesystem-plugins/cloud-font-deps.ts');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin.ts');
const {
    cloudPluginCatchUpMethods
} = require('../js/filesystem-plugins/plugins/cloud-plugin-catch-up.ts');
const { fillGlyphYMap } = require('../js/change-bridge-ydoc.ts');

describe('Mega-Round 28 collab audit fixes (#1374)', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    test('#1374.1: ws.onclose preserves error status after markSignedOut and markAccessRevoked', async () => {
        const createdSockets = [];
        const OriginalWebSocket = globalThis.WebSocket;
        class FakeWebSocket {
            static OPEN = 1;
            static CLOSED = 3;
            constructor(url) {
                this.url = url;
                this.readyState = 1;
                this.sent = [];
                this.closed = false;
                createdSockets.push(this);
            }
            send(data) {
                this.sent.push(data);
            }
            close() {
                this.closed = true;
                this.readyState = 3;
            }
        }
        globalThis.WebSocket = FakeWebSocket;
        try {
            const statuses = [];
            const adapter = new CloudAdapter({
                assetId: 'asset-1',
                documentId: 'font-core',
                onConnectionStatus: (status, detail) =>
                    statuses.push({ status, detail })
            });
            await adapter._openWebSocket('tok', 'wss://rooms.example.test/r');
            const ws = createdSockets[0];
            expect(ws).toBeDefined();

            adapter.markSignedOut();
            expect(adapter.status).toBe('error');
            statuses.length = 0;

            ws.onclose({ code: 1000, reason: 'token-expired', wasClean: true });
            expect(adapter.status).toBe('error');
            expect(statuses).toEqual([]);
            expect(adapter._ws).toBeNull();
            expect(
                adapter.connectionLifecycleState.kind === 'reconnecting'
                    ? adapter.connectionLifecycleState.timer
                    : null
            ).toBeNull();

            // _scheduleReconnect is a no-op while _signedOut is true
            adapter._reconnectForbidden = false;
            adapter._scheduleReconnect();
            expect(
                adapter.connectionLifecycleState.kind === 'reconnecting'
                    ? adapter.connectionLifecycleState.timer
                    : null
            ).toBeNull();

            // Same for markAccessRevoked
            const adapter2 = new CloudAdapter({
                assetId: 'asset-2',
                documentId: 'font-core',
                onConnectionStatus: (status, detail) =>
                    statuses.push({ status, detail })
            });
            await adapter2._openWebSocket('tok', 'wss://rooms.example.test/r');
            const ws2 = createdSockets[1];
            adapter2.markAccessRevoked('Access revoked');
            statuses.length = 0;

            ws2.onclose({ code: 1000, reason: 'closed', wasClean: true });
            expect(adapter2.status).toBe('error');
            expect(statuses).toEqual([]);
            expect(adapter2._ws).toBeNull();
            expect(
                adapter2.connectionLifecycleState.kind === 'reconnecting'
                    ? adapter2.connectionLifecycleState.timer
                    : null
            ).toBeNull();

            adapter.disconnect();
            adapter2.disconnect();
        } finally {
            globalThis.WebSocket = OriginalWebSocket;
        }
    });

    test('#1374.2: sign-out cancels connect retries and dropping non-resident rooms clears errors & retries', async () => {
        const statuses = [];
        const bridge = {
            onLocalUpdate: jest.fn(),
            offLocalUpdate: jest.fn(),
            layoutDocumentIds: () => [],
            retiredLayoutDocumentIds: () => []
        };
        const session = new CloudLiveSession({
            assetId: 'asset-1',
            token: 'tok',
            roomUrl: 'wss://rooms.example.test/r',
            websiteBaseUrl: 'https://example.test',
            bridge,
            onConnectionStatus: (status, detail) =>
                statuses.push({ status, detail }),
            refreshCredentials: async () => {
                throw new Error('room-token request failed: 401 Unauthorized');
            }
        });

        try {
            // (a) Pending connect retry timer is cancelled on 401 sign-out
            session._desiredDocumentIds.add('font-deps');
            session._scheduleConnectRetry('font-deps');
            expect(
                session.getGlyphTransportState('font-deps')?.kind ===
                    'connecting' &&
                    session.getGlyphTransportState('font-deps').retryTimer !==
                        null
            ).toBe(true);

            await expect(session._fetchFreshCredentials()).rejects.toThrow(
                '401'
            );
            expect(
                session.sessionLifecycleState.kind === 'signed-out' ||
                    session.sessionLifecycleState.kind === 'resuming-sign-in'
            ).toBe(true);
            expect(
                [...session._transportStates.values()].filter(
                    (s) => s.kind === 'connecting' && s.retryTimer !== null
                ).length
            ).toBe(0);

            // _scheduleConnectRetry refuses to arm while signed out
            session._scheduleConnectRetry('font-deps');
            expect(
                [...session._transportStates.values()].filter(
                    (s) => s.kind === 'connecting' && s.retryTimer !== null
                ).length
            ).toBe(0);

            // (b) Dropping a non-resident room from desired clears its retry timer & error
            session._transitionSessionLifecycle({
                kind: 'active',
                writeAccess: 'writable'
            });
            session._readyOnce = true;
            session._reportedConnected = true;
            const fakeCore = {
                status: 'connected',
                isTransportSynced: () => true,
                clearVisibleRebaselineNeeded: jest.fn(),
                disconnect: jest.fn()
            };
            const fakeDeps = {
                status: 'connected',
                isTransportSynced: () => true,
                clearVisibleRebaselineNeeded: jest.fn(),
                disconnect: jest.fn()
            };
            session._transportStates.set('font-core', {
                kind: 'socket',
                adapter: fakeCore
            });
            session._transportStates.set('font-deps', {
                kind: 'socket',
                adapter: fakeDeps
            });
            session._desiredDocumentIds.add('catalog:0');
            session._scheduleConnectRetry('catalog:0');
            session._setErrorEntry('catalog:0', 'room failed');
            expect(
                session.getGlyphTransportState('catalog:0')?.kind ===
                    'connecting' &&
                    session.getGlyphTransportState('catalog:0').retryTimer !==
                        null
            ).toBe(true);
            statuses.length = 0;

            await session.syncLiveDocumentIds([]);
            expect(
                session.getGlyphTransportState('catalog:0')?.kind ===
                    'connecting' &&
                    session.getGlyphTransportState('catalog:0').retryTimer !==
                        null
            ).toBe(false);
            expect(session._getErrorEntry('catalog:0') !== undefined).toBe(
                false
            );
            expect(statuses).toContainEqual({
                status: 'connected',
                detail: undefined
            });
        } finally {
            session.disconnect();
        }
    });

    test('#1374.3: BroadcastChannel dropped key marks acknowledged even before local record exists', () => {
        const OriginalBC = globalThis.BroadcastChannel;
        const channels = [];
        class FakeBroadcastChannel {
            constructor(name) {
                this.name = name;
                this.onmessage = null;
                channels.push(this);
            }
            postMessage(data) {
                for (const ch of channels) {
                    if (ch !== this && ch.name === this.name) {
                        ch.onmessage?.({ data });
                    }
                }
            }
            close() {}
        }
        globalThis.BroadcastChannel = FakeBroadcastChannel;
        try {
            const walA = new CloudDurableWal();
            const walB = new CloudDurableWal();
            walA._ensurePeerChannel();
            walB._ensurePeerChannel();

            const rec = {
                assetId: 'asset-1',
                documentId: 'glyph:g1',
                clientTransactionId: 'tx-race'
            };
            const key = recordKey(rec);
            expect(walB.isAcknowledged(rec)).toBe(false);

            walA._announceDropped([key]);
            expect(walB.isAcknowledged(rec)).toBe(true);

            walA.close();
            walB.close();
        } finally {
            globalThis.BroadcastChannel = OriginalBC;
        }
    });

    test('#1374.4 & .5: CloudPlugin sparse helpers avoid full model.toJSON() when bridge lookups exist', async () => {
        const plugin = new CloudPlugin('https://example.test');
        const toJsonSpy = jest.fn(() => {
            throw new Error('model.toJSON should not be called');
        });
        const prevFontManager = window.fontManager;
        const prevBridge = window.patchSyncEngine;
        window.fontManager = {
            currentFont: {
                fontModel: { toJSON: toJsonSpy }
            }
        };

        try {
            const glyphDoc = new Y.Doc();
            fillGlyphYMap(
                { id: 'gid-a', name: 'A', layers: [] },
                glyphDoc.getMap('glyph')
            );
            const mockBridge = {
                hasSparseWorkingSet: () => true,
                refreshOwnedCatalogFromYDoc: jest.fn(),
                listLiveCatalogGlyphIds: () => ['gid-a', 'gid-b', 'gid-c'],
                listSparseWorkingGlyphIds: () => ['gid-a'],
                glyphNameForId: (id) => (id === 'gid-a' ? 'A' : null),
                getDocumentInstance: (docId) =>
                    docId === 'glyph:gid-a' ? glyphDoc : null
            };
            window.patchSyncEngine = mockBridge;

            expect(plugin._liveGlyphCount()).toBe(3);
            expect(plugin._residentWorkingGlyphNames(mockBridge)).toEqual([
                'A'
            ]);
            expect(toJsonSpy).not.toHaveBeenCalled();
            glyphDoc.destroy();
        } finally {
            window.fontManager = prevFontManager;
            window.patchSyncEngine = prevBridge;
        }
    });

    test('#1374.6: catalogNameIndexFromEntries preserves cache identity, invalidates on change, and computes namesByLength lazily', () => {
        const catalog = [
            { glyphId: 'id-a', name: 'a', generation: 1 },
            { glyphId: 'id-long', name: 'longname', generation: 1 }
        ];
        const first = catalogNameIndexFromEntries(catalog);
        const second = catalogNameIndexFromEntries(catalog);
        expect(second).toBe(first);
        expect(first.idByName.get('a')).toBe('id-a');
        expect(first.namesByLength).toEqual(['longname', 'a']);

        // Generation bump invalidates cache
        const updated = [
            { glyphId: 'id-a', name: 'a', generation: 2 },
            { glyphId: 'id-long', name: 'longname', generation: 1 }
        ];
        const third = catalogNameIndexFromEntries(updated);
        expect(third).not.toBe(first);
        expect(third.idByName.get('longname')).toBe('id-long');

        // Exported key helper remains functional
        expect(catalogNameIndexCacheKeyFromEntries(catalog)).toBe(
            'id-a\x00a\x001\nid-long\x00longname\x001'
        );
    });

    test('#1374.8: _finishGlyphCatchUpSettle deduplicates retryIds and _clearPartedOutbound clears retry timer', async () => {
        jest.useFakeTimers();
        const timerSpy = jest.fn();
        const adapter = new CloudAdapter({
            assetId: 'asset-1',
            documentId: 'font-core'
        });
        adapter._transitionOutboundQueue({
            kind: 'sending-parted',
            parted: {
                ws: null,
                packet: { update: new Uint8Array([1]) },
                parts: [],
                baseTransactionId: 'tx-1',
                next: 0,
                inFlightSeq: null,
                tailFullRetries: 0,
                retryTimer: setTimeout(timerSpy, 1000)
            }
        });
        adapter._clearPartedOutbound();
        expect(
            adapter.outboundQueueState.kind === 'sending-parted'
                ? adapter.outboundQueueState.parted
                : null
        ).toBeNull();
        jest.advanceTimersByTime(2000);
        expect(timerSpy).not.toHaveBeenCalled();
        jest.useRealTimers();

        const scheduled = [];
        const enqueued = [];
        const liveSession = { id: 'live' };
        const host = {
            _liveSession: liveSession,
            _glyphCatchUpStates: new Map(),
            _scheduleResidentClosureHydration: jest.fn(),
            _scheduleGlyphCatchUpRetry: (ids) => scheduled.push(...ids),
            _enqueueGlyphCatchUp: (ids) => enqueued.push(...ids)
        };
        const bridge = {
            noteGlyphCatchUpPending: jest.fn(),
            hasSparseWorkingSet: () => false
        };
        cloudPluginCatchUpMethods._finishGlyphCatchUpSettle.call(
            host,
            bridge,
            ['g1'],
            ['g1', 'g2']
        );
        expect(scheduled).toEqual(['g1']);
        await Promise.resolve();
        expect(enqueued).toEqual(['g2']);
    });
});
