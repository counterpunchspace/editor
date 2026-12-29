/**
 * Cycle 62 Wave 1B unit tests:
 * 1. Deferred Save As normalization avoids double-encoding 1,000+ glyph shards
 *    when the bridge is unchanged, diffs only non-glyph shards if normalization
 *    touched them, and falls back to full re-encode when state mutates.
 * 2. `cloud-open-prefetch.ts` keeps `fontCompilation.initialize()` running
 *    after `ensureRustKernelReady()` even when `prefetch.abort()` cancels
 *    speculative HTTP `/pack` fetches on sparse open.
 * 3. `overview-view.ts` awaits in-flight hidden idle tile builds before show,
 *    guards idle builds against font-switch epoch changes, observes both
 *    `class` (`.hidden`) and `style` (`display: none`) visibility transitions,
 *    and yields visible `fontReady` refresh to `requestAnimationFrame`.
 * 4. `_ensureSaveGrant` validates `expiresAt` / `exp` before reusing a cached
 *    grant and clears expired grants when refresh fails.
 */

const Y = require('yjs');
const {
    recaptureCloudSaveSeedAfterDisconnect
} = require('../js/filesystem-plugins/plugins/cloud-plugin-support');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');
const {
    consumeSpeculativeCloudOpenPrefetch,
    startSpeculativeCloudOpenPrefetch
} = require('../js/filesystem-plugins/plugins/cloud-open-prefetch');
const {
    FONT_CORE_DOCUMENT_ID,
    FONT_DEPS_DOCUMENT_ID,
    glyphDocumentId
} = require('../js/filesystem-plugins/cloud-document-set');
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

function makeEncodedYDocBytes(key, value) {
    const doc = new Y.Doc();
    doc.getMap('font').set(key, value);
    return Y.encodeStateAsUpdate(doc);
}

describe('Cycle 62 Wave 1B Task 1: deferred normalization avoids full glyph re-encode', () => {
    const originalFontManager = window.fontManager;
    const originalPatchSyncEngine = window.patchSyncEngine;

    afterEach(() => {
        window.fontManager = originalFontManager;
        window.patchSyncEngine = originalPatchSyncEngine;
        jest.restoreAllMocks();
    });

    function makeMockBridge({
        coreBytes,
        depsBytes,
        glyphBytes,
        coreSv,
        mutateCoreOnAdopt = false
    }) {
        let currentCoreBytes = coreBytes;
        let currentCoreSv = coreSv;
        const encodeDocumentSetForSeed = jest.fn(() => [
            { documentId: FONT_CORE_DOCUMENT_ID, bytes: currentCoreBytes },
            { documentId: FONT_DEPS_DOCUMENT_ID, bytes: depsBytes },
            { documentId: glyphDocumentId('g-1'), bytes: glyphBytes }
        ]);
        const encodeNonGlyphShardsForSeed = jest.fn(() => [
            { documentId: FONT_CORE_DOCUMENT_ID, bytes: currentCoreBytes },
            { documentId: FONT_DEPS_DOCUMENT_ID, bytes: depsBytes }
        ]);
        const adoptPreparedSeedShards = jest.fn(() => {
            if (mutateCoreOnAdopt) {
                currentCoreBytes = makeEncodedYDocBytes('upm', 2000);
                currentCoreSv = new Uint8Array([9, 9]);
            }
        });
        return {
            encodeDocumentSetForSeed,
            encodeNonGlyphShardsForSeed,
            adoptPreparedSeedShards,
            encodeDocumentStateVector: jest.fn(() => currentCoreSv),
            readFontJson: jest.fn(() => ({
                upm: 1000,
                glyphs: [{ id: 'g-1', name: 'A' }]
            }))
        };
    }

    test('skips encodeDocumentSetForSeed and returns no changedShards when unchanged after deferred normalization', async () => {
        const coreBytes = makeEncodedYDocBytes('upm', 1000);
        const depsBytes = makeEncodedYDocBytes('deps', 1);
        const glyphBytes = makeEncodedYDocBytes('name', 'A');
        const coreSv = new Uint8Array([1, 2, 3]);
        const bridge = makeMockBridge({
            coreBytes,
            depsBytes,
            glyphBytes,
            coreSv
        });

        window.patchSyncEngine = bridge;
        window.fontManager = {
            currentFont: { documentState: { changeVersion: 7 } }
        };

        const seed = {
            bridge,
            fontJson: { upm: 1000, glyphs: [{ id: 'g-1', name: 'A' }] },
            shards: [
                { documentId: FONT_CORE_DOCUMENT_ID, bytes: coreBytes },
                { documentId: FONT_DEPS_DOCUMENT_ID, bytes: depsBytes },
                { documentId: glyphDocumentId('g-1'), bytes: glyphBytes }
            ],
            glyphCount: 1,
            byteLength:
                coreBytes.byteLength +
                depsBytes.byteLength +
                glyphBytes.byteLength,
            captureEncodeMs: 5,
            changeVersion: 7,
            coreStateVector: coreSv,
            deferredNormalization: true
        };

        const plugin = Object.create(CloudPlugin.prototype);
        plugin._currentFontJson = () => seed.fontJson;
        plugin._applyDeferredSeedNormalizationAfterDisconnect(seed);

        const result = await recaptureCloudSaveSeedAfterDisconnect(seed);
        expect(bridge.adoptPreparedSeedShards).toHaveBeenCalledTimes(1);
        expect(bridge.encodeNonGlyphShardsForSeed).toHaveBeenCalledTimes(1);
        expect(bridge.encodeDocumentSetForSeed).not.toHaveBeenCalled();
        expect(result.changedShards).toEqual([]);
        expect(result.seed).toBe(seed);
    });

    test('re-encodes only non-glyph shards when deferred normalization mutates font-core', async () => {
        const coreBytes = makeEncodedYDocBytes('upm', 1000);
        const depsBytes = makeEncodedYDocBytes('deps', 1);
        const glyphBytes = makeEncodedYDocBytes('name', 'A');
        const coreSv = new Uint8Array([1, 2, 3]);
        const bridge = makeMockBridge({
            coreBytes,
            depsBytes,
            glyphBytes,
            coreSv,
            mutateCoreOnAdopt: true
        });

        window.patchSyncEngine = bridge;
        window.fontManager = {
            currentFont: { documentState: { changeVersion: 7 } }
        };

        const seed = {
            bridge,
            fontJson: { upm: 1000, glyphs: [{ id: 'g-1', name: 'A' }] },
            shards: [
                { documentId: FONT_CORE_DOCUMENT_ID, bytes: coreBytes },
                { documentId: FONT_DEPS_DOCUMENT_ID, bytes: depsBytes },
                { documentId: glyphDocumentId('g-1'), bytes: glyphBytes }
            ],
            glyphCount: 1,
            byteLength:
                coreBytes.byteLength +
                depsBytes.byteLength +
                glyphBytes.byteLength,
            captureEncodeMs: 5,
            changeVersion: 7,
            coreStateVector: coreSv,
            deferredNormalization: true
        };

        const plugin = Object.create(CloudPlugin.prototype);
        plugin._currentFontJson = () => seed.fontJson;
        plugin._applyDeferredSeedNormalizationAfterDisconnect(seed);

        const result = await recaptureCloudSaveSeedAfterDisconnect(seed);
        expect(bridge.encodeNonGlyphShardsForSeed).toHaveBeenCalledTimes(1);
        expect(bridge.encodeDocumentSetForSeed).not.toHaveBeenCalled();
        expect(result.changedShards.map((s) => s.documentId)).toEqual([
            FONT_CORE_DOCUMENT_ID
        ]);
        expect(result.seed.shards.map((s) => s.documentId).sort()).toEqual([
            FONT_CORE_DOCUMENT_ID,
            FONT_DEPS_DOCUMENT_ID,
            glyphDocumentId('g-1')
        ]);
    });

    test('falls back to full encodeDocumentSetForSeed when changeVersion advances during Pass 1 or after normalization', async () => {
        const coreBytes = makeEncodedYDocBytes('upm', 1000);
        const depsBytes = makeEncodedYDocBytes('deps', 1);
        const glyphBytes = makeEncodedYDocBytes('name', 'A');
        const coreSv = new Uint8Array([1, 2, 3]);
        const bridge = makeMockBridge({
            coreBytes,
            depsBytes,
            glyphBytes,
            coreSv
        });

        window.patchSyncEngine = bridge;
        window.fontManager = {
            currentFont: { documentState: { changeVersion: 8 } }
        };

        const seed = {
            bridge,
            fontJson: { upm: 1000, glyphs: [{ id: 'g-1', name: 'A' }] },
            shards: [
                { documentId: FONT_CORE_DOCUMENT_ID, bytes: coreBytes },
                { documentId: FONT_DEPS_DOCUMENT_ID, bytes: depsBytes },
                { documentId: glyphDocumentId('g-1'), bytes: glyphBytes }
            ],
            glyphCount: 1,
            byteLength:
                coreBytes.byteLength +
                depsBytes.byteLength +
                glyphBytes.byteLength,
            captureEncodeMs: 5,
            changeVersion: 7,
            coreStateVector: coreSv,
            deferredNormalization: true
        };

        const plugin = Object.create(CloudPlugin.prototype);
        plugin._currentFontJson = () => seed.fontJson;
        plugin._applyDeferredSeedNormalizationAfterDisconnect(seed);

        await recaptureCloudSaveSeedAfterDisconnect(seed);
        expect(bridge.encodeDocumentSetForSeed).toHaveBeenCalledTimes(1);
    });
});

describe('Cycle 62 Wave 1B Task 2: speculative worker WASM init survives prefetch abort', () => {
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

    test('abort() cancels HTTP fetch signal without cancelling fontCompilation.initialize()', async () => {
        global.Worker = class MockWorker {};
        const kernelGate = createDeferred();

        jest.spyOn(rustKernel, 'ensureRustKernelReady').mockReturnValue(
            kernelGate.promise
        );
        const initSpy = jest
            .spyOn(fontCompilation, 'initialize')
            .mockResolvedValue(true);

        let fetchSignal = null;
        global.fetch = jest.fn((_url, init) => {
            fetchSignal = init?.signal ?? null;
            return new Promise(() => {});
        });

        const entry = startSpeculativeCloudOpenPrefetch('asset-sparse-abort');
        entry.abort();
        expect(fetchSignal?.aborted).toBe(true);
        expect(initSpy).not.toHaveBeenCalled();

        kernelGate.resolve({});
        await flushMicrotasks();

        expect(initSpy).toHaveBeenCalledTimes(1);
    });
});

describe('Cycle 62 Wave 1B Task 3: overview-view race, visibility observer, and visible rAF yield', () => {
    let syncGlyphs;
    let renderGlyphOutlines;
    let setOutlinePaintAllowed;
    let originalPerformanceMark;
    let originalPerformanceMeasure;
    let trackedListeners;
    let addEventListenerSpy;

    beforeEach(() => {
        jest.useFakeTimers();
        jest.clearAllTimers();
        jest.resetModules();

        trackedListeners = [];
        const origAdd = window.addEventListener.bind(window);
        addEventListenerSpy = jest
            .spyOn(window, 'addEventListener')
            .mockImplementation((type, listener, options) => {
                trackedListeners.push([type, listener, options]);
                return origAdd(type, listener, options);
            });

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
        if (addEventListenerSpy) {
            addEventListenerSpy.mockRestore();
        }
        for (const [type, listener, options] of trackedListeners) {
            window.removeEventListener(type, listener, options);
        }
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

    test('awaits in-flight hidden idle tile build before renderGlyphOutlines on show', async () => {
        const idleBuildGate = createDeferred();
        const callOrder = [];
        syncGlyphs = jest.fn(() => {
            callOrder.push('syncGlyphs:start');
            return idleBuildGate.promise.then(() => {
                callOrder.push('syncGlyphs:end');
            });
        });
        renderGlyphOutlines = jest.fn(async () => {
            callOrder.push('renderGlyphOutlines');
        });

        document.body.innerHTML = `
            <div id="view-overview" class="view collapsed-width">
                <div class="view-content"></div>
            </div>
        `;
        require('../js/overview-view');
        await flushMicrotasks();

        window.dispatchEvent(
            new CustomEvent('fontReady', {
                detail: { openSessionId: 'race-session', openedAt: 0 }
            })
        );
        // Trigger the 1000ms idle fallback timer so runIdleBuild starts syncGlyphs.
        jest.advanceTimersByTime(1000);
        await flushMicrotasks();
        expect(callOrder).toEqual(['syncGlyphs:start']);

        // Show overview while idle build is still in flight.
        document
            .getElementById('view-overview')
            .classList.remove('collapsed-width');
        await flushMicrotasks();

        // renderGlyphOutlines must NOT run until the in-flight syncGlyphs resolves.
        expect(renderGlyphOutlines).not.toHaveBeenCalled();

        idleBuildGate.resolve();
        await flushMicrotasks();
        await jest.runOnlyPendingTimersAsync();
        await flushMicrotasks();

        expect(callOrder).toEqual([
            'syncGlyphs:start',
            'syncGlyphs:end',
            'renderGlyphOutlines'
        ]);
    });

    test('observes .hidden removal and style.display changes to flush deferred overview', async () => {
        document.body.innerHTML = `
            <div id="view-overview" class="view hidden">
                <div class="view-content"></div>
            </div>
        `;
        require('../js/overview-view');
        await flushMicrotasks();

        window.dispatchEvent(
            new CustomEvent('fontReady', {
                detail: { openSessionId: 'hidden-class-session', openedAt: 0 }
            })
        );
        await flushMicrotasks();
        expect(syncGlyphs).not.toHaveBeenCalled();

        // Removing `.hidden` must flush tiles + render.
        document.getElementById('view-overview').classList.remove('hidden');
        await flushMicrotasks();
        await jest.runOnlyPendingTimersAsync();
        await flushMicrotasks();
        await jest.runOnlyPendingTimersAsync();
        await flushMicrotasks();
        expect(syncGlyphs).toHaveBeenCalledTimes(1);
        expect(renderGlyphOutlines).toHaveBeenCalledTimes(1);

        // Now hide via `style.display = 'none'`, trigger a new fontReady, then show via style.
        syncGlyphs.mockClear();
        renderGlyphOutlines.mockClear();
        const el = document.getElementById('view-overview');
        el.style.display = 'none';
        await flushMicrotasks();

        window.dispatchEvent(
            new CustomEvent('fontReady', {
                detail: { openSessionId: 'hidden-style-session', openedAt: 0 }
            })
        );
        await flushMicrotasks();
        expect(syncGlyphs).not.toHaveBeenCalled();

        el.style.display = 'flex';
        await flushMicrotasks();
        await jest.runOnlyPendingTimersAsync();
        await flushMicrotasks();
        await jest.runOnlyPendingTimersAsync();
        await flushMicrotasks();
        expect(syncGlyphs).toHaveBeenCalledTimes(1);
        expect(renderGlyphOutlines).toHaveBeenCalledTimes(1);
    });

    test('visible overview yields fontReady refresh to requestAnimationFrame instead of blocking microtask', async () => {
        const completed = [];
        const onComplete = (event) => completed.push(event.detail);
        window.addEventListener('overviewInitialRenderComplete', onComplete);
        try {
            document.body.innerHTML = `
                <div id="view-overview" class="view focused">
                    <div class="view-content"></div>
                </div>
            `;
            require('../js/overview-view');
            await flushMicrotasks();
            syncGlyphs.mockClear();
            renderGlyphOutlines.mockClear();

            window.dispatchEvent(
                new CustomEvent('fontReady', {
                    detail: { openSessionId: 'visible-raf', openedAt: 0 }
                })
            );
            // Microtask alone must NOT synchronously build tiles.
            await flushMicrotasks();
            expect(syncGlyphs).not.toHaveBeenCalled();
            expect(renderGlyphOutlines).not.toHaveBeenCalled();

            // Next animation frames complete the build and emit overviewInitialRenderComplete.
            await jest.runOnlyPendingTimersAsync();
            await flushMicrotasks();
            await jest.runOnlyPendingTimersAsync();
            await flushMicrotasks();
            await jest.runOnlyPendingTimersAsync();
            await flushMicrotasks();

            expect(syncGlyphs).toHaveBeenCalledTimes(1);
            expect(renderGlyphOutlines).toHaveBeenCalledTimes(1);
            expect(completed).toHaveLength(1);
            expect(completed[0]).toEqual(
                expect.objectContaining({
                    openSessionId: 'visible-raf',
                    success: true
                })
            );
        } finally {
            window.removeEventListener(
                'overviewInitialRenderComplete',
                onComplete
            );
        }
    });
});

describe('Cycle 62 Wave 1B Task 4: _ensureSaveGrant expiry validation', () => {
    const originalFetch = global.fetch;

    afterEach(() => {
        global.fetch = originalFetch;
        jest.restoreAllMocks();
    });

    test('refreshes an expired cached save grant and reuses a fresh one', async () => {
        const freshGrant = {
            token: 'fresh-grant',
            expiresAt: Date.now() + 60_000
        };
        global.fetch = jest.fn(async () => ({
            ok: true,
            json: async () => ({ grant: freshGrant })
        }));

        const adapter = new CloudAdapter({
            assetId: 'asset-grant-expiry',
            websiteBaseUrl: 'https://example.test'
        });

        // Expired grant must be cleared and refreshed.
        adapter.setSaveGrant(
            { token: 'stale-grant', expiresAt: Date.now() + 1_000 },
            500
        );
        await adapter._ensureSaveGrant(100);
        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(adapter._saveGrant).toEqual(freshGrant);

        // Fresh grant with sufficient glyphCount must be reused without fetching.
        await adapter._ensureSaveGrant(100);
        expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    test('clears expired save grant when refresh fails so stale grant is never reused', async () => {
        global.fetch = jest.fn(async () => ({
            ok: false,
            status: 503
        }));

        const adapter = new CloudAdapter({
            assetId: 'asset-grant-fail',
            websiteBaseUrl: 'https://example.test'
        });
        adapter.setSaveGrant(
            { token: 'expired-grant', expiresAt: Date.now() - 10_000 },
            500
        );

        await adapter._ensureSaveGrant(100);
        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(adapter._saveGrant).toBeNull();
    });
});
