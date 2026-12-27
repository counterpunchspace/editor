/**
 * Targeted regression tests for Mega-Round 42 cloud-collab audit items
 * (#2100.1–#2100.8 + #2103.1–#2103.4 confirmed prod bugs).
 */

const { CloudAdapter } = require('../js/cloud-adapter');
const {
    cloudAdapterTimeoutMethods: cloudAdapterLivenessMethods
} = require('../js/cloud-adapter-timeouts');
const { CloudLiveSession } = require('../js/cloud-live-session');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');
const {
    cloudPluginCatchUpMethods
} = require('../js/filesystem-plugins/plugins/cloud-plugin-catch-up');
const {
    cloudPluginSaveAsMethods
} = require('../js/filesystem-plugins/plugins/cloud-plugin-save-as');
const { CloudRefusalError } = require('../js/cloud-adapter-support');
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
        assetId: 'asset-m42',
        websiteBaseUrl: 'https://example.test',
        token: makeJwtToken({
            role: 'editor',
            exp: Math.floor(Date.now() / 1000) + 3600
        }),
        roomUrl: 'wss://rooms.example.test/room/asset-m42',
        bridge,
        ...overrides
    });
}

describe('Mega-Round 42 cloud-collab audit fixes', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    describe('#2100.1: CloudAdapter OutboundQueueState guards halted and read-only-kept', () => {
        test('_holdOutboundTransient does not overwrite halted or read-only-kept states', () => {
            jest.useFakeTimers();
            const statusCalls = [];
            const adapter = new CloudAdapter({
                assetId: 'asset-1',
                onConnectionStatus: (status, detail) =>
                    statusCalls.push({ status, detail })
            });

            const haltErr = new Error('envelope too large');
            adapter._transitionOutboundQueue({
                kind: 'halted',
                error: haltErr
            });
            adapter._holdOutboundTransient(5, 'tail_full');
            expect(adapter.outboundQueueState).toEqual({
                kind: 'halted',
                error: haltErr
            });
            expect(statusCalls).toEqual([]);

            adapter._transitionOutboundQueue({ kind: 'read-only-kept' });
            adapter._holdOutboundTransient(6, 'tail_full');
            expect(adapter.outboundQueueState).toEqual({
                kind: 'read-only-kept'
            });
            expect(statusCalls).toEqual([]);
        });
    });

    describe('#2100.2: ConnectionLifecycleState leaves reconnecting on _clearReconnectTimer / browser-online', () => {
        test('_clearReconnectTimer transitions reconnecting to disconnected so browser-online enters connecting', () => {
            jest.useFakeTimers();
            const adapter = new CloudAdapter({ assetId: 'asset-2' });
            adapter._bridge = {
                encodeBridgeState: jest.fn(),
                applyYDocUpdateSilent: jest.fn()
            };
            adapter._reconnectDirectConnection = jest
                .fn()
                .mockResolvedValue(undefined);
            adapter._scheduleReconnect();
            expect(adapter.connectionLifecycleState.kind).toBe('reconnecting');

            adapter._handleBrowserOnline();
            expect(adapter.connectionLifecycleState.kind).toBe('connecting');
            expect(adapter._reconnectDirectConnection).toHaveBeenCalledTimes(1);
        });
    });

    describe('#2100.3: CloudLiveSession draining restore, disconnect _sessionErrors cleanup, and outbox retryTimer cleanup', () => {
        test('_closeDrainedGlyphSocket restores socket ownership if glyph became desired again', () => {
            const session = makeSession();
            const fakeAdapter = {
                disconnect: jest.fn(),
                isTransportSynced: () => true
            };
            const drain = {
                kind: 'draining',
                adapter: fakeAdapter,
                unsubscribe: jest.fn(),
                timer: null,
                pendingCheckTimer: null
            };
            session._transportStates.set('glyph:g1', drain);
            session._desiredDocumentIds.add('glyph:g1');

            session._closeDrainedGlyphSocket('glyph:g1', drain, 'acknowledged');

            expect(fakeAdapter.disconnect).not.toHaveBeenCalled();
            expect(session.getGlyphTransportState('glyph:g1')).toEqual({
                kind: 'socket',
                adapter: fakeAdapter
            });
            session.disconnect();
        });

        test('disconnect() clears _sessionErrors and _clearAllHttpOutboxes/_httpOutboxes.delete cancel retryTimers', () => {
            jest.useFakeTimers();
            const session = makeSession();
            const retryFn = jest.fn();
            const timer1 = setTimeout(retryFn, 5000);
            const timer2 = setTimeout(retryFn, 5000);
            session._timers.add(timer1);
            session._timers.add(timer2);

            session._transportStates.set('glyph:g1', {
                kind: 'http',
                outbox: {
                    packets: [],
                    phase: {
                        kind: 'retry-waiting',
                        attempts: 1,
                        refreshed: false,
                        lastRefreshedToken: null,
                        timer: timer1
                    }
                }
            });
            session._transportStates.set('glyph:g2', {
                kind: 'http',
                outbox: {
                    packets: [],
                    phase: {
                        kind: 'retry-waiting',
                        attempts: 1,
                        refreshed: false,
                        lastRefreshedToken: null,
                        timer: timer2
                    }
                }
            });

            session._clearAllHttpOutboxes();
            jest.advanceTimersByTime(6000);
            expect(retryFn).not.toHaveBeenCalled();

            session._setErrorEntry('__ready_barrier__', 'boom');
            expect(session._allErrorEntries().length).toBe(1);
            session.disconnect();
            expect(session._allErrorEntries().length).toBe(0);
        });
    });

    describe('#2100.4: CloudPlugin GlyphCatchUpState clears attempts, forceBody, and retryIds on terminal error', () => {
        test('terminal catch-up failure transitions state to terminal and clears all retry/forceBody state', async () => {
            const plugin = new CloudPlugin();
            const terminalErr = new CloudRefusalError('glyph:g1', {
                code: 'clock_gap',
                message: 'clock gap'
            });
            const bridge = {
                listGlyphRevisionTokens: () => [
                    { glyphId: 'g1', revision: 'rev-1' }
                ],
                hasResidentGlyphDocument: () => false,
                isDeletedGlyphDocument: () => false,
                noteGlyphCatchUpInFlight: jest.fn(),
                noteGlyphCatchUpPending: jest.fn(),
                markDocumentBroken: jest.fn(),
                glyphDocumentIdForName: (name) =>
                    name === 'A' ? 'glyph:g1' : null
            };
            plugin._activeAssetId = 'asset-4';
            plugin._activeAssetSizeBridge = bridge;
            plugin._updateConnectionStatus = jest.fn();
            plugin._liveSession = {
                hasSyncedLiveDocument: () => false,
                catchUpDocuments: jest.fn().mockRejectedValue(terminalErr)
            };

            // Pre-populate retry/attempt/forceBody state before terminal error
            plugin._glyphCatchUpStates.set('glyph:g1', {
                kind: 'pending-retry',
                attempts: 3,
                forceBody: true,
                queuedForRetry: true
            });
            expect(plugin.isGlyphCatchUpInFlight('A')).toBe(true);

            cloudPluginCatchUpMethods._enqueueGlyphCatchUp.call(
                plugin,
                ['g1'],
                { includeUnloaded: true }
            );
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();

            expect(plugin.getGlyphCatchUpState('glyph:g1')).toEqual({
                kind: 'terminal',
                error: terminalErr
            });
            expect(plugin.isGlyphCatchUpInFlight('A')).toBe(false);
        });
    });

    describe('#2100.5: CloudPlugin OpenAssetState preserves sparseHydration on retry and cancels pending bootstrap on disconnect', () => {
        test('offline open retry preserves requested sparseHydration flag', async () => {
            jest.useFakeTimers();
            const plugin = new CloudPlugin();
            const seenSparse = [];
            let callCount = 0;
            plugin._openAssetInternal = jest.fn(async (_assetId, options) => {
                callCount += 1;
                seenSparse.push(options?.sparseHydration);
                if (callCount === 1) {
                    throw new TypeError('Failed to fetch');
                }
            });

            plugin._pendingSparseHydration = true;
            await expect(plugin.openAsset('asset-sparse')).rejects.toThrow(
                'Failed to fetch'
            );
            expect(plugin.openAssetState.kind).toBe('retry-scheduled');
            expect(plugin.openAssetState.sparseHydration).toBe(true);

            await jest.advanceTimersByTimeAsync(1100);
            expect(seenSparse).toEqual([true, true]);
            expect(plugin.openAssetState.kind).toBe('idle');
            plugin._cancelOpenRetry();
        });

        test('_disconnectCurrent invokes _cancelPendingBootstrap', () => {
            const plugin = new CloudPlugin();
            const cancelSpy = jest.fn();
            plugin._cancelPendingBootstrap = cancelSpy;
            plugin._disconnectCurrent();
            expect(cancelSpy).toHaveBeenCalledTimes(1);
            expect(plugin._cancelPendingBootstrap).toBeNull();
        });
    });

    describe('#2100.6: CloudPlugin.saveAs sets _activeAssetId before _attachLiveSession', () => {
        test('_activeAssetId is already set during _attachLiveSession and stays when it fails after finalize (CT-47)', async () => {
            const seenAssetIdDuringAttach = [];
            const host = {
                _websiteBaseUrl: 'https://example.test',
                _eligibility: { ok: true },
                _activeAssetId: null,
                _ensureCloudUser: jest.fn().mockResolvedValue({ id: 'u1' }),
                prepareToSeed: jest.fn().mockResolvedValue(undefined),
                _consumePreparedSeed: jest.fn().mockReturnValue({
                    bridge: {},
                    shards: [
                        { documentId: 'font-core', bytes: new Uint8Array([1]) }
                    ],
                    byteLength: 100,
                    glyphCount: 1,
                    captureEncodeMs: 1
                }),
                _ensureCloudSizePolicy: jest.fn().mockResolvedValue(null),
                _warnBeforeNearLimitCloudSave: jest.fn(),
                _fetchRoomToken: jest.fn().mockResolvedValue({
                    token: makeJwtToken({
                        role: 'owner',
                        exp: Math.floor(Date.now() / 1000) + 3600
                    }),
                    roomUrl: 'wss://rooms.example.test/room/new-asset'
                }),
                _disconnectCurrent: jest.fn(function () {
                    this._activeAssetId = null;
                }),
                _abortPendingAsset: jest.fn().mockResolvedValue(undefined),
                _attachLiveSession: jest.fn(async function () {
                    seenAssetIdDuringAttach.push(this._activeAssetId);
                    throw new Error('attach failed');
                }),
                _finalizePendingAsset: jest.fn(),
                _cacheAssetRole: jest.fn(),
                _fetchAssetLimits: jest.fn().mockResolvedValue(null),
                _finalizeCurrentFontAsSavedCloudAsset: jest.fn(),
                _updateConnectionStatus: jest.fn(),
                connectToRoom: jest.fn().mockResolvedValue(undefined)
            };

            const origFetch = global.fetch;
            global.fetch = jest.fn().mockResolvedValue({
                ok: true,
                status: 200,
                json: async () => ({ id: 'new-asset', role: 'owner' }),
                text: async () =>
                    JSON.stringify({ id: 'new-asset', role: 'owner' })
            });
            const { CloudAdapter } = require('../js/cloud-adapter');
            jest.spyOn(
                CloudAdapter.prototype,
                'seedDocumentSet'
            ).mockResolvedValue({
                coreCheckpointLogId: 1,
                attestations: []
            });
            const supportMod = require('../js/filesystem-plugins/plugins/cloud-plugin-support');
            jest.spyOn(
                supportMod,
                'prepareAndCreatePendingCloudAsset'
            ).mockResolvedValue({
                asset: { id: 'new-asset', role: 'owner' },
                seed: {
                    bridge: {},
                    shards: [
                        { documentId: 'font-core', bytes: new Uint8Array([1]) }
                    ],
                    byteLength: 100,
                    glyphCount: 1,
                    captureEncodeMs: 1
                }
            });
            jest.spyOn(
                supportMod,
                'recaptureCloudSaveSeedIfBridgeChanged'
            ).mockImplementation(async (s) => s);

            try {
                await expect(
                    cloudPluginSaveAsMethods.saveAs.call(host, 'MyFont')
                ).resolves.toBe('new-asset');
                expect(seenAssetIdDuringAttach).toEqual(['new-asset']);
                expect(host._activeAssetId).toBe('new-asset');
                expect(host._abortPendingAsset).not.toHaveBeenCalled();
                window.dispatchEvent(new Event('online'));
                expect(host.connectToRoom).toHaveBeenCalledWith('new-asset');
            } finally {
                global.fetch = origFetch;
            }
        });
    });

    describe('#2100.7: CloudLiveSession hot getters iterate _transportStates directly', () => {
        test('transferActivity and _hasErroredDocuments read _transportStates directly', () => {
            const session = makeSession();

            session._transportStates.set('glyph:g1', {
                kind: 'http',
                outbox: {
                    packets: [{ clientTransactionId: 'tx1' }],
                    phase: {
                        kind: 'idle',
                        attempts: 0,
                        refreshed: false,
                        lastRefreshedToken: null
                    }
                }
            });
            expect(session.transferActivity).toBe('sending');

            expect(session._hasErroredDocuments()).toBe(false);
            session._sessionErrors.set('__ready_barrier__', 'err');
            expect(session._hasErroredDocuments()).toBe(true);
            session.disconnect();
        });
    });

    describe('#2100.8: Dead liveness _clearReconnectTimer removed & _connectDocument preserves http: error', () => {
        test('cloudAdapterLivenessMethods no longer defines orphaned _clearReconnectTimer', () => {
            expect(
                cloudAdapterLivenessMethods._clearReconnectTimer
            ).toBeUndefined();
        });

        test('_connectDocument moves http:<docId> errored state into _sessionErrors', () => {
            const session = makeSession();
            session._transportStates.set('glyph:g1', {
                kind: 'errored',
                detail: 'HTTP outbox halted',
                errorKey: 'http:glyph:g1'
            });
            session._desiredDocumentIds.add('glyph:g1');
            jest.spyOn(
                CloudAdapter.prototype,
                'connectWithCredentials'
            ).mockReturnValue(new Promise(() => {}));

            void session._connectDocument('glyph:g1');
            expect(session._getErrorEntry('http:glyph:g1')).toBe(
                'HTTP outbox halted'
            );
            session.disconnect();
        });
    });

    describe('#2103.1 & #2103.2: Reconnect ready-barrier & visible rebaseline failures schedule fail-closed retry', () => {
        test('#2103.1: transient reconnect ready-barrier error keeps error status and retries to recovery', async () => {
            jest.useFakeTimers();
            const statuses = [];
            const session = makeSession({
                onConnectionStatus: (status, detail) =>
                    statuses.push({ status, detail })
            });
            session._readyOnce = true;
            session._reportedConnected = true;
            session._waitForLiveTransportSynced = jest
                .fn()
                .mockResolvedValue(undefined);
            let attempt = 0;
            session._catchUpLiveSubsetAndDeps = jest.fn(async () => {
                attempt += 1;
                if (attempt === 1) {
                    throw new Error('503 service unavailable');
                }
            });
            session._replayPendingHttpWal = jest
                .fn()
                .mockResolvedValue(undefined);
            session.flushPendingHttpPublishes = jest
                .fn()
                .mockResolvedValue(undefined);

            await expect(session._runSessionReadyBarrier()).rejects.toThrow(
                '503 service unavailable'
            );
            expect(statuses[statuses.length - 1]).toEqual({
                status: 'error',
                detail: '503 service unavailable'
            });
            expect(
                session.readyBarrierState.kind === 'retry-scheduled' &&
                    session.readyBarrierState.mode === 'reconnect'
                    ? session.readyBarrierState.timer
                    : null
            ).not.toBeNull();

            await jest.advanceTimersByTimeAsync(10_100);
            expect(attempt).toBe(2);
            expect(statuses[statuses.length - 1].status).toBe('connected');
            expect(session._allErrorEntries().length).toBe(0);
            session.disconnect();
        });

        test('#2103.2: visible reconnect rebaseline failure keeps syncing status and retries to recovery', async () => {
            jest.useFakeTimers();
            const statuses = [];
            const session = makeSession({
                onConnectionStatus: (status, detail) =>
                    statuses.push({ status, detail })
            });
            session._readyOnce = true;
            session._reportedConnected = true;
            const fakeCore = {
                needsVisibleRebaseline: true,
                clearVisibleRebaselineNeeded: jest.fn(function () {
                    this.needsVisibleRebaseline = false;
                }),
                disconnect: jest.fn()
            };
            session._transportStates.set(FONT_CORE_DOCUMENT_ID, {
                kind: 'socket',
                adapter: fakeCore
            });
            session._waitForLiveTransportSynced = jest
                .fn()
                .mockResolvedValue(undefined);
            session._catchUpLiveSubsetAndDeps = jest
                .fn()
                .mockResolvedValue(undefined);
            session._replayPendingHttpWal = jest
                .fn()
                .mockResolvedValue(undefined);
            session.flushPendingHttpPublishes = jest
                .fn()
                .mockResolvedValue(undefined);

            const origSync = window.syncRustCacheAndRefreshCanvas;
            let rebaselineCalls = 0;
            window.syncRustCacheAndRefreshCanvas = jest.fn(async () => {
                rebaselineCalls += 1;
                if (rebaselineCalls === 1) {
                    throw new Error('rebaseline transient failure');
                }
            });

            try {
                await session._runSessionReadyBarrier();
                expect(statuses[statuses.length - 1]).toEqual({
                    status: 'syncing',
                    detail: 'Visible cloud rebaseline failed'
                });
                expect(
                    session.readyBarrierState.kind === 'retry-scheduled' &&
                        session.readyBarrierState.mode === 'reconnect'
                        ? session.readyBarrierState.timer
                        : null
                ).not.toBeNull();

                await jest.advanceTimersByTimeAsync(10_100);
                expect(rebaselineCalls).toBe(2);
                expect(
                    fakeCore.clearVisibleRebaselineNeeded
                ).toHaveBeenCalledTimes(1);
                expect(statuses[statuses.length - 1].status).toBe('connected');
            } finally {
                window.syncRustCacheAndRefreshCanvas = origSync;
                session.disconnect();
            }
        });
    });

    describe('#2103.3: CloudAdapter backs off instead of reconnecting with stale token when forced refresh fails', () => {
        test('schedules reconnect retry when _staleAccessPending is true even if JWT is unexpired', async () => {
            jest.useFakeTimers();
            const adapter = new CloudAdapter({
                assetId: 'asset-3',
                refreshCredentials: jest
                    .fn()
                    .mockRejectedValue(new Error('503 upstream timeout'))
            });
            adapter._bridge = {
                encodeBridgeState: jest.fn(),
                applyYDocUpdateSilent: jest.fn()
            };
            adapter._directConnection = {
                token: makeJwtToken({
                    role: 'editor',
                    exp: Math.floor(Date.now() / 1000) + 3600
                }),
                roomUrl: 'wss://rooms.example.test/room/asset-3'
            };
            adapter._setStaleAccessPending(true);
            const connectSpy = jest.spyOn(adapter, '_connectWithCredentials');

            await adapter._reconnectDirectConnection();

            expect(connectSpy).not.toHaveBeenCalled();
            expect(adapter.connectionLifecycleState.kind).toBe('reconnecting');
            expect(adapter._lastReconnectReason).toBe(
                'credential-refresh-failed'
            );
            adapter.disconnect();
        });
    });

    describe('#2103.4: Offline-backed-off HTTP outbox wakes immediately on reconnect and online', () => {
        test('_wakeRetryWaitingHttpOutboxes clears retryTimer and pumps queue on online event', () => {
            jest.useFakeTimers();
            const session = makeSession();
            const pumpSpy = jest
                .spyOn(session, '_pumpHttpPublishQueue')
                .mockImplementation(() => {});
            const retryTimer = setTimeout(() => {}, 60_000);
            session._timers.add(retryTimer);
            const outbox = {
                packets: [{ clientTransactionId: 'tx-1', written: true }],
                phase: {
                    kind: 'retry-waiting',
                    attempts: 5,
                    refreshed: true,
                    lastRefreshedToken: null,
                    timer: retryTimer
                }
            };
            session._transportStates.set('glyph:g1', { kind: 'http', outbox });

            window.dispatchEvent(new Event('online'));

            expect(
                outbox.phase.kind === 'retry-waiting'
                    ? outbox.phase.timer
                    : null
            ).toBeNull();
            expect(outbox.phase.attempts).toBe(0);
            expect(outbox.phase.refreshed).toBe(false);
            expect(pumpSpy).toHaveBeenCalledTimes(1);
            session.disconnect();
        });
    });

    describe('#2199: font-core server-state rebaseline resets fullFontCompilation worker document tracking', () => {
        test('resets fullFontCompilation tracking synchronously so subsequent font-core updates do not mirror to stale worker', async () => {
            const { FontCompilation } = require('../js/font-compilation');
            const fullComp = new FontCompilation();
            const postMessageSpy = jest.fn((msg) => {
                queueMicrotask(() => {
                    fullComp.handleWorkerMessage({
                        data: {
                            id: msg.id,
                            type: `${msg.type}Result`,
                            loadedDocumentIds: [FONT_CORE_DOCUMENT_ID]
                        }
                    });
                });
            });
            fullComp.isInitialized = true;
            fullComp.worker = { postMessage: postMessageSpy };
            await fullComp.seedWorkerDocumentSet([
                {
                    documentId: FONT_CORE_DOCUMENT_ID,
                    bytes: new Uint8Array([1, 2, 3])
                }
            ]);
            expect(fullComp.hasSeededWorkerDocuments()).toBe(true);
            postMessageSpy.mockClear();

            const origFull = window.fullFontCompilation;
            const origEdit = window.fontCompilation;
            window.fullFontCompilation = fullComp;
            window.fontCompilation = undefined;

            try {
                const markBroken = jest.fn();
                const adapter = new CloudAdapter({
                    assetId: 'asset-rebaseline',
                    documentId: FONT_CORE_DOCUMENT_ID
                });
                adapter._bridge = {
                    applyYDocUpdateSilent: jest.fn(),
                    encodeDocumentState: jest.fn(() => new Uint8Array([1])),
                    markDocumentBroken: markBroken
                };
                adapter._applyServerStateToBridge = jest.fn();

                // Applying font-core server state synchronously resets
                // fullFontCompilation tracking even when fontCompilation is absent.
                const ok = adapter._scheduleWorkerBridgeSyncAfterServerState();
                expect(ok).toBe(true);
                expect(fullComp.hasSeededWorkerDocuments()).toBe(false);

                // Subsequent font-core mirror check skips fullFontCompilation
                // and never marks font-core broken.
                if (fullComp.hasSeededWorkerDocuments()) {
                    await fullComp.applyWorkerDocumentUpdate(
                        FONT_CORE_DOCUMENT_ID,
                        new Uint8Array([4, 5])
                    );
                }
                expect(postMessageSpy).not.toHaveBeenCalled();
                expect(markBroken).not.toHaveBeenCalled();
                adapter.disconnect();
            } finally {
                window.fullFontCompilation = origFull;
                window.fontCompilation = origEdit;
            }
        });

        test('CT-331: font-core R2 checkpoint bootstrap resets fullFontCompilation tracking before applyFullState and checkpoint reseed', async () => {
            const { FontCompilation } = require('../js/font-compilation');
            const fullComp = new FontCompilation();
            const postMessageSpy = jest.fn((msg) => {
                queueMicrotask(() => {
                    fullComp.handleWorkerMessage({
                        data: {
                            id: msg.id,
                            type: `${msg.type}Result`,
                            loadedDocumentIds: [FONT_CORE_DOCUMENT_ID]
                        }
                    });
                });
            });
            fullComp.isInitialized = true;
            fullComp.worker = { postMessage: postMessageSpy };
            await fullComp.seedWorkerDocumentSet([
                {
                    documentId: FONT_CORE_DOCUMENT_ID,
                    bytes: new Uint8Array([1, 2, 3])
                }
            ]);
            expect(fullComp.hasSeededWorkerDocuments()).toBe(true);
            postMessageSpy.mockClear();

            const origFull = window.fullFontCompilation;
            const origEdit = window.fontCompilation;
            window.fullFontCompilation = fullComp;
            window.fontCompilation = undefined;

            try {
                const applyFullState = jest.fn();
                const adapter = new CloudAdapter({
                    assetId: 'asset-r2-bootstrap',
                    documentId: FONT_CORE_DOCUMENT_ID
                });
                adapter._bridge = {
                    applyFullState,
                    roomLayout: null
                };

                adapter._applyServerStateToBridge(new Uint8Array([9, 8, 7]));
                expect(applyFullState).toHaveBeenCalledTimes(1);
                expect(fullComp.hasSeededWorkerDocuments()).toBe(false);

                // Also verify _reseedEditingWorkerFromBridgeAfterCheckpoint
                // resets fullFontCompilation even when fontCompilation is absent.
                await fullComp.seedWorkerDocumentSet([
                    {
                        documentId: FONT_CORE_DOCUMENT_ID,
                        bytes: new Uint8Array([1, 2, 3])
                    }
                ]);
                expect(fullComp.hasSeededWorkerDocuments()).toBe(true);
                await adapter._reseedEditingWorkerFromBridgeAfterCheckpoint(
                    'R2 checkpoint bootstrap'
                );
                expect(fullComp.hasSeededWorkerDocuments()).toBe(false);
                adapter.disconnect();
            } finally {
                window.fullFontCompilation = origFull;
                window.fontCompilation = origEdit;
            }
        });
    });
});
