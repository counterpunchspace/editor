/**
 * Cycle 61 Wave 1B unit tests:
 * 1. `cloud-open-prefetch.ts`: worker WASM init waits on `ensureRustKernelReady()`
 *    (not `structuralPackPromise`), respects `abort()`, and scales glyph `/pack`
 *    concurrency by glyph count.
 * 2. `overview-view.ts`: defers hidden full-font tile build off the `fontReady`
 *    microtask, emits `overviewInitialRenderComplete` immediately so startup does
 *    not hang, and renders fresh tiles immediately when Overview becomes visible.
 * 3. `cloud-plugin-support.ts` / `cloud-plugin-save-as.ts` / `cloud-plugin-measure.ts`:
 *    inline `seedGrant` validation & consumption, `'owner'` role caching on inline
 *    credentials, and inline `roomToken`/`roomUrl` reuse in `measureCloudSeedBatch`.
 */

const Y = require('yjs');
const {
    chooseGlyphPackConcurrency,
    consumeSpeculativeCloudOpenPrefetch,
    startSpeculativeCloudOpenPrefetch
} = require('../js/filesystem-plugins/plugins/cloud-open-prefetch');
const {
    FONT_CORE_DOCUMENT_ID
} = require('../js/filesystem-plugins/cloud-document-set');
const {
    createPendingCloudAsset,
    isUsableInlineSeedGrant
} = require('../js/filesystem-plugins/plugins/cloud-plugin-support');
const {
    cloudPluginSaveAsMethods
} = require('../js/filesystem-plugins/plugins/cloud-plugin-save-as');
const {
    cloudPluginMeasureMethods
} = require('../js/filesystem-plugins/plugins/cloud-plugin-measure');
const { CloudAdapter } = require('../js/cloud-adapter');
const { fontCompilation } = require('../js/font-compilation');
const rustKernel = require('../js/rust-kernel');

function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 6) {
    for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
    }
}

describe('Cycle 61 Wave 1B: cloud-open-prefetch concurrency & WASM overlap', () => {
    const originalFetch = global.fetch;
    const originalWorker = global.Worker;

    afterEach(() => {
        global.fetch = originalFetch;
        if (originalWorker === undefined) {
            delete global.Worker;
        } else {
            global.Worker = originalWorker;
        }
        jest.restoreAllMocks();
        consumeSpeculativeCloudOpenPrefetch('__cleanup__');
    });

    test('chooseGlyphPackConcurrency coalesces lanes for small and medium fonts', () => {
        expect(chooseGlyphPackConcurrency(0)).toBe(1);
        expect(chooseGlyphPackConcurrency(600)).toBe(1);
        expect(chooseGlyphPackConcurrency(601)).toBe(2);
        expect(chooseGlyphPackConcurrency(1058)).toBe(2);
        expect(chooseGlyphPackConcurrency(1800)).toBe(2);
        expect(chooseGlyphPackConcurrency(1801)).toBe(5);
        expect(chooseGlyphPackConcurrency(5000)).toBe(5);
    });

    test('starts fontCompilation.initialize() once ensureRustKernelReady() resolves without waiting for structuralPackPromise', async () => {
        global.Worker = class MockWorker {};
        const kernelGate = createDeferred();
        const structuralGate = createDeferred();

        jest.spyOn(rustKernel, 'ensureRustKernelReady').mockReturnValue(
            kernelGate.promise
        );
        const initSpy = jest
            .spyOn(fontCompilation, 'initialize')
            .mockResolvedValue(true);

        global.fetch = jest.fn(async () => ({
            ok: true,
            status: 200,
            text: async () =>
                JSON.stringify({
                    token: 'tok-wasm',
                    roomUrl: 'https://rooms.test/asset-wasm',
                    glyphShardIds: Array.from(
                        { length: 1058 },
                        (_, i) => `glyph:g${i}`
                    )
                })
        }));

        const hydrateCalls = [];
        jest.spyOn(
            CloudAdapter.prototype,
            'hydrateDocumentSet'
        ).mockImplementation(async (_token, _roomUrl, documentIds, options) => {
            hydrateCalls.push({
                ids: [...documentIds],
                concurrency: options?.concurrency
            });
            if (documentIds.includes(FONT_CORE_DOCUMENT_ID)) {
                return await structuralGate.promise;
            }
            return new Map();
        });

        const entry = startSpeculativeCloudOpenPrefetch('asset-wasm');
        expect(initSpy).not.toHaveBeenCalled();

        kernelGate.resolve({});
        await flushMicrotasks();

        // Worker WASM init started even though structuralPackPromise is still pending.
        expect(initSpy).toHaveBeenCalledTimes(1);

        structuralGate.resolve(
            new Map([[FONT_CORE_DOCUMENT_ID, new Uint8Array([1])]])
        );
        await entry.structuralPackPromise;
        await entry.glyphPackPromise;

        const glyphCall = hydrateCalls.find(
            (c) => !c.ids.includes(FONT_CORE_DOCUMENT_ID)
        );
        expect(glyphCall).toBeTruthy();
        expect(glyphCall.concurrency).toBe(2);
    });

    test('abort() before ensureRustKernelReady() settles still runs fontCompilation.initialize() while aborting HTTP fetches', async () => {
        global.Worker = class MockWorker {};
        const kernelGate = createDeferred();

        jest.spyOn(rustKernel, 'ensureRustKernelReady').mockReturnValue(
            kernelGate.promise
        );
        const initSpy = jest
            .spyOn(fontCompilation, 'initialize')
            .mockResolvedValue(true);
        let capturedSignal = null;
        global.fetch = jest.fn((_url, init) => {
            capturedSignal = init?.signal ?? null;
            return new Promise(() => {});
        });

        const entry = startSpeculativeCloudOpenPrefetch('asset-wasm-abort');
        entry.abort();
        expect(capturedSignal?.aborted).toBe(true);
        kernelGate.resolve({});
        await flushMicrotasks();

        // Cycle 62: worker WASM startup is detached from speculative HTTP prefetch abort.
        expect(initSpy).toHaveBeenCalledTimes(1);
    });
});

describe('Cycle 61 Wave 1B: overview-view hidden startup deferral', () => {
    let syncGlyphs;
    let renderGlyphOutlines;
    let setOutlinePaintAllowed;
    let originalPerformanceMark;
    let originalPerformanceMeasure;

    beforeEach(() => {
        jest.useFakeTimers();
        jest.clearAllTimers();
        jest.resetModules();

        global.requestAnimationFrame = (cb) => setTimeout(cb, 0);
        global.cancelAnimationFrame = (id) => clearTimeout(id);
        window.requestAnimationFrame = global.requestAnimationFrame;
        window.cancelAnimationFrame = global.cancelAnimationFrame;

        originalPerformanceMark = performance.mark;
        originalPerformanceMeasure = performance.measure;
        performance.mark = jest.fn();
        performance.measure = jest.fn();

        Object.defineProperty(document, 'readyState', {
            configurable: true,
            value: 'complete'
        });

        document.body.innerHTML = `
            <div id="view-overview" class="view collapsed-width">
                <div class="view-content"></div>
            </div>
        `;

        syncGlyphs = jest.fn().mockResolvedValue(undefined);
        renderGlyphOutlines = jest.fn().mockResolvedValue(undefined);
        setOutlinePaintAllowed = jest.fn();

        window.currentFontModel = {
            glyphs: [{ name: 'A' }, { name: 'B' }]
        };
        window.GlyphOverview = jest.fn().mockImplementation(() => ({
            syncGlyphs,
            renderGlyphOutlines,
            setOutlinePaintAllowed,
            syncActiveGlyphFocus: jest.fn(),
            attachPropertyPanel: jest.fn()
        }));
        window.glyphOverviewFilterManager = null;
        window.timelineSpanStart = jest.fn(() => 'span');
        window.timelineSpanEnd = jest.fn();
    });

    afterEach(() => {
        jest.runOnlyPendingTimers();
        jest.useRealTimers();
        jest.restoreAllMocks();
        performance.mark = originalPerformanceMark;
        performance.measure = originalPerformanceMeasure;
        delete window.currentFontModel;
        delete window.GlyphOverview;
        delete window.glyphOverviewFilterManager;
        delete window.timelineSpanStart;
        delete window.timelineSpanEnd;
        delete window.requestAnimationFrame;
        delete window.cancelAnimationFrame;
        delete global.requestAnimationFrame;
        delete global.cancelAnimationFrame;
    });

    test('defers tile build when collapsed-width, emits overviewInitialRenderComplete immediately, and flushes fresh tiles on show', async () => {
        const completed = [];
        const onComplete = (event) => completed.push(event.detail);
        window.addEventListener('overviewInitialRenderComplete', onComplete);
        try {
            require('../js/overview-view');
            await flushMicrotasks();

            // Hidden at init: did not build tiles.
            expect(syncGlyphs).not.toHaveBeenCalled();

            window.dispatchEvent(
                new CustomEvent('fontReady', {
                    detail: {
                        path: 'test.babelfont',
                        openSessionId: 'hidden-session-1',
                        openedAt: 0
                    }
                })
            );
            await flushMicrotasks();

            // fontReady did not run synchronous/microtask tile build or outline paint.
            expect(syncGlyphs).not.toHaveBeenCalled();
            expect(renderGlyphOutlines).not.toHaveBeenCalled();
            // Startup wait gate still resolves immediately.
            expect(completed).toHaveLength(1);
            expect(completed[0]).toEqual(
                expect.objectContaining({
                    openSessionId: 'hidden-session-1',
                    reason: 'fontReady-deferred-hidden',
                    success: true
                })
            );

            // Switching to Overview view immediately builds tiles + renders outlines.
            const overviewView = document.getElementById('view-overview');
            overviewView.classList.remove('collapsed-width');
            await flushMicrotasks();
            await jest.runOnlyPendingTimersAsync();
            await flushMicrotasks();
            await jest.runOnlyPendingTimersAsync();
            await flushMicrotasks();

            expect(syncGlyphs).toHaveBeenCalledTimes(1);
            expect(renderGlyphOutlines).toHaveBeenCalledTimes(1);
        } finally {
            window.removeEventListener(
                'overviewInitialRenderComplete',
                onComplete
            );
        }
    });
});

describe('Cycle 61 Wave 1B: inline seedGrant & roomToken reuse', () => {
    const originalFetch = global.fetch;

    afterEach(() => {
        global.fetch = originalFetch;
        jest.restoreAllMocks();
        delete window.authManager;
        delete window.patchSyncEngine;
        delete window.fontManager;
    });

    test('isUsableInlineSeedGrant rejects mismatched assetId, expired grant, and short glyphCount', () => {
        const now = 1_700_000_000_000;
        const valid = {
            assetId: 'a1',
            glyphCount: 100,
            expiresAt: now + 60_000,
            signature: 'sig'
        };
        expect(
            isUsableInlineSeedGrant(valid, {
                assetId: 'a1',
                glyphCount: 100,
                now
            })
        ).toBe(true);
        expect(
            isUsableInlineSeedGrant(valid, {
                assetId: 'a2',
                glyphCount: 100,
                now
            })
        ).toBe(false);
        expect(
            isUsableInlineSeedGrant(valid, {
                assetId: 'a1',
                glyphCount: 101,
                now
            })
        ).toBe(false);
        expect(
            isUsableInlineSeedGrant(
                { ...valid, expiresAt: now + 1_000 },
                { assetId: 'a1', glyphCount: 100, now }
            )
        ).toBe(false);
    });

    test('createPendingCloudAsset preserves inline seedGrant independently of roomToken', async () => {
        const grant = {
            assetId: 'asset-inline',
            glyphCount: 50,
            expiresAt: Date.now() + 60_000,
            signature: 'abc'
        };
        global.fetch = jest.fn(async () => ({
            ok: true,
            json: async () => ({
                asset: {
                    id: 'asset-inline',
                    name: 'Test',
                    role: 'owner',
                    ownerUserId: 'u1',
                    createdAt: 1,
                    updatedAt: 1
                },
                seedGrant: grant
            })
        }));

        const asset = await createPendingCloudAsset({
            websiteBaseUrl: 'https://example.test',
            name: 'Test',
            estimatedSeedBytes: 1000,
            estimatedGlyphCount: 50
        });
        expect(asset.seedGrant).toEqual(grant);
        expect(asset.roomToken).toBeUndefined();
    });

    test('saveAs consumes inline seedGrant, skips _ensureSaveGrant, and caches owner role', async () => {
        const grant = {
            assetId: 'asset-save-as',
            glyphCount: 5,
            expiresAt: Date.now() + 60_000,
            signature: 'sig'
        };
        const fetchMock = jest.fn(async (url) => {
            if (String(url).endsWith('/api/cloud/assets')) {
                return {
                    ok: true,
                    json: async () => ({
                        asset: {
                            id: 'asset-save-as',
                            name: 'Inline',
                            role: 'owner',
                            ownerUserId: 'u1',
                            createdAt: 1,
                            updatedAt: 1
                        },
                        roomToken: 'opaque-room-token',
                        roomUrl: 'wss://rooms.test/room/asset-save-as',
                        seedGrant: grant
                    })
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });
        global.fetch = fetchMock;

        const ensureSaveGrantSpy = jest
            .spyOn(CloudAdapter.prototype, '_ensureSaveGrant')
            .mockResolvedValue(undefined);
        const seedDocSpy = jest
            .spyOn(CloudAdapter.prototype, 'seedDocumentSet')
            .mockImplementation(async function () {
                expect(this._saveGrant).toEqual(grant);
                return {
                    coreCheckpointLogId: 1,
                    attestations: []
                };
            });

        window.patchSyncEngine = {
            listLiveGlyphDocumentIds: () => [],
            getDocumentInstance: () => null,
            getFontJsonSnapshot: () => ({ glyphs: [{ name: 'A' }] }),
            capturePreparedSeedShards: undefined
        };

        const coreDoc = new Y.Doc();
        coreDoc.getMap('font').set('units_per_em', 1000);
        const coreBytes = Y.encodeStateAsUpdate(coreDoc);

        const cacheAssetRole = jest.fn();
        const fetchRoomToken = jest.fn();
        const host = Object.assign(Object.create(cloudPluginSaveAsMethods), {
            _websiteBaseUrl: 'https://example.test',
            _eligibility: { cloudHostingEnabled: true },
            _activeAssetId: null,
            _liveSession: null,
            _ensureCloudUser: jest.fn().mockResolvedValue({ id: 'u1' }),
            _ensureCloudSizePolicy: jest.fn().mockResolvedValue(null),
            _warnBeforeNearLimitCloudSave: jest.fn(),
            _fetchRoomToken: fetchRoomToken,
            _disconnectCurrent: jest.fn(),
            _abortPendingAsset: jest.fn().mockResolvedValue(undefined),
            _attachLiveSession: jest.fn().mockResolvedValue(undefined),
            _finalizePendingAsset: jest.fn().mockResolvedValue(undefined),
            _cacheAssetRole: cacheAssetRole,
            _fetchAssetLimits: jest.fn().mockResolvedValue(null),
            _finalizeCurrentFontAsSavedCloudAsset: jest.fn(),
            prepareToSeed: jest.fn().mockResolvedValue(undefined),
            _consumePreparedSeed: jest.fn().mockReturnValue({
                shards: [
                    {
                        documentId: FONT_CORE_DOCUMENT_ID,
                        bytes: coreBytes
                    }
                ],
                glyphCount: 5,
                byteLength: coreBytes.byteLength,
                captureEncodeMs: 1,
                bridge: window.patchSyncEngine,
                detached: false
            })
        });

        await host.saveAs('Inline');

        expect(fetchRoomToken).not.toHaveBeenCalled();
        expect(ensureSaveGrantSpy).not.toHaveBeenCalled();
        expect(seedDocSpy).toHaveBeenCalledTimes(1);
        expect(cacheAssetRole).toHaveBeenCalledWith('asset-save-as', 'owner');
    });

    test('measureCloudSeedBatch consumes inline roomToken/roomUrl and seedGrant', async () => {
        const grant = {
            assetId: 'asset-measure',
            glyphCount: 3,
            expiresAt: Date.now() + 60_000,
            signature: 'sig'
        };
        global.fetch = jest.fn(async () => ({
            ok: true,
            json: async () => ({
                asset: {
                    id: 'asset-measure',
                    name: 'Measure',
                    role: 'owner',
                    ownerUserId: 'u1',
                    createdAt: 1,
                    updatedAt: 1
                },
                roomToken: 'opaque-measure-token',
                roomUrl: 'wss://rooms.test/room/asset-measure',
                seedGrant: grant
            })
        }));

        const seedDocSpy = jest
            .spyOn(CloudAdapter.prototype, 'seedDocumentSet')
            .mockImplementation(async function (token, roomUrl) {
                expect(token).toBe('opaque-measure-token');
                expect(roomUrl).toBe('wss://rooms.test/room/asset-measure');
                expect(this._saveGrant).toEqual(grant);
                return {
                    coreCheckpointLogId: 1,
                    attestations: []
                };
            });

        const coreDoc = new Y.Doc();
        coreDoc.getMap('font').set('units_per_em', 1000);
        const coreBytes = Y.encodeStateAsUpdate(coreDoc);

        window.patchSyncEngine = {
            listLiveGlyphDocumentIds: () => [],
            getDocumentInstance: () => null,
            getFontJsonSnapshot: () => ({ glyphs: [{ name: 'A' }] })
        };
        const fetchRoomToken = jest.fn();
        const host = Object.assign(Object.create(cloudPluginMeasureMethods), {
            _websiteBaseUrl: 'https://example.test',
            _eligibility: { cloudHostingEnabled: true },
            _ensureCloudUser: jest.fn().mockResolvedValue({ id: 'u1' }),
            _fetchRoomToken: fetchRoomToken,
            _finalizePendingAsset: jest.fn().mockResolvedValue(undefined),
            _abortPendingAsset: jest.fn().mockResolvedValue(undefined),
            prepareToSeed: jest.fn().mockResolvedValue(undefined),
            _consumePreparedSeed: jest.fn().mockReturnValue({
                shards: [
                    {
                        documentId: FONT_CORE_DOCUMENT_ID,
                        bytes: coreBytes
                    }
                ],
                glyphCount: 3,
                byteLength: coreBytes.byteLength,
                captureEncodeMs: 0,
                bridge: window.patchSyncEngine,
                detached: false
            })
        });

        await host.measureCloudSeedBatch('Measure', 1);

        expect(fetchRoomToken).not.toHaveBeenCalled();
        expect(seedDocSpy).toHaveBeenCalledTimes(1);
    });
});
