/**
 * Cycle 64 Wave 1B unit & regression tests:
 * 1. `cloud-open-prefetch.ts`: 25ms `structuralHeadStartPromise` stagger after
 *    `roomTokenPromise` resolves, immediate short-circuit when
 *    `structuralPackPromise` resolves sooner, and clean cancellation on `abort()`.
 * 2. `cloud-adapter-shard-io.ts`: decoupled `_saveGrantInFlight` abort handling
 *    so aborting Caller A's signal rejects only Caller A without aborting the
 *    shared `/seed-grant` fetch or rejecting Caller B, while aborting ALL active
 *    callers aborts the underlying fetch.
 */

const {
    STRUCTURAL_PACK_HEAD_START_MS,
    consumeSpeculativeCloudOpenPrefetch,
    startSpeculativeCloudOpenPrefetch
} = require('../js/filesystem-plugins/plugins/cloud-open-prefetch');
const { hydratedShards } = require('./helpers/hydrated-shards');
const {
    FONT_CORE_DOCUMENT_ID
} = require('../js/filesystem-plugins/cloud-document-set');
const { CloudAdapter } = require('../js/cloud-adapter');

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

describe('Cycle 64 Wave 1B: cloud-open-prefetch 25ms structural head-start stagger', () => {
    const originalFetch = global.fetch;

    afterEach(() => {
        global.fetch = originalFetch;
        jest.useRealTimers();
        jest.restoreAllMocks();
        consumeSpeculativeCloudOpenPrefetch('__cleanup__');
    });

    test('staggers glyph /pack by 25ms after roomTokenPromise resolves while structural /pack is in flight', async () => {
        jest.useFakeTimers();
        const structuralGate = createDeferred();
        const hydrateCalls = [];

        global.fetch = jest.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                token: 'tok-c64-stagger',
                roomUrl: 'https://rooms.test/asset-c64-stagger',
                glyphShardIds: ['glyph:g1', 'glyph:g2']
            })
        }));

        jest.spyOn(
            CloudAdapter.prototype,
            'hydrateDocumentSet'
        ).mockImplementation(async (_token, _roomUrl, documentIds) => {
            hydrateCalls.push([...documentIds]);
            if (documentIds.includes(FONT_CORE_DOCUMENT_ID)) {
                return await structuralGate.promise;
            }
            return hydratedShards([
                ['glyph:g1', new Uint8Array([1])],
                ['glyph:g2', new Uint8Array([2])]
            ]);
        });

        expect(STRUCTURAL_PACK_HEAD_START_MS).toBe(25);
        const entry = startSpeculativeCloudOpenPrefetch('asset-c64-stagger');
        await entry.roomTokenPromise;
        await flushMicrotasks();

        expect(hydrateCalls).toHaveLength(1);
        expect(hydrateCalls[0]).toContain(FONT_CORE_DOCUMENT_ID);

        // At 24ms, glyph /pack still waits for the structural head start.
        jest.advanceTimersByTime(STRUCTURAL_PACK_HEAD_START_MS - 1);
        await flushMicrotasks();
        expect(hydrateCalls).toHaveLength(1);

        // At 25ms, glyph /pack starts overlapping with structural /pack.
        jest.advanceTimersByTime(1);
        const glyphResult = await entry.glyphPackPromise;
        expect(hydrateCalls).toHaveLength(2);
        expect(hydrateCalls[1]).toEqual(['glyph:g1', 'glyph:g2']);
        expect(glyphResult?.shards.size).toBe(2);

        structuralGate.resolve(
            new Map([[FONT_CORE_DOCUMENT_ID, new Uint8Array([9])]])
        );
        await entry.structuralPackPromise;
    });

    test('short-circuits the 25ms stagger immediately when structuralPackPromise resolves early', async () => {
        jest.useFakeTimers();
        const structuralGate = createDeferred();
        const hydrateCalls = [];

        global.fetch = jest.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                token: 'tok-c64-fast',
                roomUrl: 'https://rooms.test/asset-c64-fast',
                glyphShardIds: ['glyph:g1']
            })
        }));

        jest.spyOn(
            CloudAdapter.prototype,
            'hydrateDocumentSet'
        ).mockImplementation(async (_token, _roomUrl, documentIds) => {
            hydrateCalls.push([...documentIds]);
            if (documentIds.includes(FONT_CORE_DOCUMENT_ID)) {
                return await structuralGate.promise;
            }
            return hydratedShards([['glyph:g1', new Uint8Array([1])]]);
        });

        const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
        const clearTimeoutSpy = jest.spyOn(global, 'clearTimeout');
        const entry = startSpeculativeCloudOpenPrefetch('asset-c64-fast');
        await entry.roomTokenPromise;
        await flushMicrotasks();

        expect(hydrateCalls).toHaveLength(1);
        const headStartCallIndex = setTimeoutSpy.mock.calls.findIndex(
            ([, delay]) => delay === STRUCTURAL_PACK_HEAD_START_MS
        );
        expect(headStartCallIndex).toBeGreaterThanOrEqual(0);
        const headStartTimerId =
            setTimeoutSpy.mock.results[headStartCallIndex]?.value;

        // Structural resolves after only 5ms: glyph /pack launches immediately
        // without waiting the remaining 20ms, and the 25ms timer is cleared.
        jest.advanceTimersByTime(5);
        structuralGate.resolve(
            new Map([[FONT_CORE_DOCUMENT_ID, new Uint8Array([9])]])
        );
        const glyphResult = await entry.glyphPackPromise;
        expect(hydrateCalls).toHaveLength(2);
        expect(hydrateCalls[1]).toEqual(['glyph:g1']);
        expect(glyphResult?.shards.size).toBe(1);
        expect(clearTimeoutSpy).toHaveBeenCalledWith(headStartTimerId);
    });

    test('abort() cancels the pending 25ms head-start timer cleanly and resolves glyphPackPromise to null', async () => {
        jest.useFakeTimers();
        const structuralGate = createDeferred();
        const hydrateCalls = [];

        global.fetch = jest.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                token: 'tok-c64-abort',
                roomUrl: 'https://rooms.test/asset-c64-abort',
                glyphShardIds: ['glyph:g1', 'glyph:g2']
            })
        }));

        jest.spyOn(
            CloudAdapter.prototype,
            'hydrateDocumentSet'
        ).mockImplementation(async (_token, _roomUrl, documentIds) => {
            hydrateCalls.push([...documentIds]);
            if (documentIds.includes(FONT_CORE_DOCUMENT_ID)) {
                return await structuralGate.promise;
            }
            return hydratedShards([['glyph:g1', new Uint8Array([1])]]);
        });

        const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
        const clearTimeoutSpy = jest.spyOn(global, 'clearTimeout');
        const entry = startSpeculativeCloudOpenPrefetch('asset-c64-abort');
        await entry.roomTokenPromise;
        await flushMicrotasks();

        expect(hydrateCalls).toHaveLength(1);
        const headStartCallIndex = setTimeoutSpy.mock.calls.findIndex(
            ([, delay]) => delay === STRUCTURAL_PACK_HEAD_START_MS
        );
        expect(headStartCallIndex).toBeGreaterThanOrEqual(0);
        const headStartTimerId =
            setTimeoutSpy.mock.results[headStartCallIndex]?.value;

        // Abort mid-stagger (at 10ms): timer must be cleared and glyph /pack
        // must never start even after advancing well past 25ms.
        jest.advanceTimersByTime(10);
        const timersBeforeAbort = jest.getTimerCount();
        entry.abort();
        expect(clearTimeoutSpy).toHaveBeenCalledWith(headStartTimerId);
        expect(jest.getTimerCount()).toBeLessThan(timersBeforeAbort);

        const glyphResult = await entry.glyphPackPromise;
        expect(glyphResult).toBeNull();

        jest.advanceTimersByTime(100);
        await flushMicrotasks();
        expect(hydrateCalls).toHaveLength(1);

        structuralGate.resolve(
            new Map([[FONT_CORE_DOCUMENT_ID, new Uint8Array([9])]])
        );
        await entry.structuralPackPromise;
    });
});

describe('Cycle 64 Wave 1B: decoupled _saveGrantInFlight abort handling', () => {
    const originalFetch = global.fetch;

    afterEach(() => {
        global.fetch = originalFetch;
        jest.restoreAllMocks();
    });

    test('aborting Caller A does NOT abort shared /seed-grant fetch or reject Caller B', async () => {
        const grantGate = createDeferred();
        let fetchSignal = null;
        let fetchCount = 0;
        const grant = {
            assetId: 'asset-c64-decoupled',
            glyphCount: 50,
            expiresAt: Date.now() + 60_000,
            signature: 'decoupled-sig'
        };

        global.fetch = jest.fn(async (url, init) => {
            if (String(url).endsWith('/seed-grant')) {
                fetchCount += 1;
                fetchSignal = init?.signal ?? null;
                await grantGate.promise;
                if (fetchSignal?.aborted) {
                    throw new DOMException(
                        'The operation was aborted.',
                        'AbortError'
                    );
                }
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ grant })
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        const adapter = new CloudAdapter({
            assetId: 'asset-c64-decoupled',
            websiteBaseUrl: 'https://example.test'
        });

        const controllerA = new AbortController();
        const controllerB = new AbortController();

        const promiseA = adapter._ensureSaveGrant(50, controllerA.signal);
        const promiseB = adapter._ensureSaveGrant(50, controllerB.signal);

        expect(fetchCount).toBe(1);
        expect(fetchSignal?.aborted).toBe(false);

        // Caller A aborts: only Caller A rejects, shared fetch keeps running.
        controllerA.abort();
        await expect(promiseA).rejects.toMatchObject({ name: 'AbortError' });
        expect(fetchSignal?.aborted).toBe(false);

        // Underlying fetch finishes: Caller B resolves with the grant populated.
        grantGate.resolve();
        await expect(promiseB).resolves.toBeUndefined();
        expect(adapter._saveGrant).toEqual(grant);
        expect(fetchCount).toBe(1);
        adapter.disconnect();
    });

    test('aborting ALL active callers aborts the underlying /seed-grant fetch and clears _saveGrantInFlight', async () => {
        const grantGate = createDeferred();
        const fetchSignals = [];
        const freshGrant = {
            assetId: 'asset-c64-abort-all',
            glyphCount: 50,
            expiresAt: Date.now() + 60_000,
            signature: 'fresh-after-abort'
        };

        global.fetch = jest.fn(async (url, init) => {
            if (String(url).endsWith('/seed-grant')) {
                const sig = init?.signal ?? null;
                fetchSignals.push(sig);
                if (fetchSignals.length === 1) {
                    await grantGate.promise;
                    if (sig?.aborted) {
                        throw new DOMException(
                            'The operation was aborted.',
                            'AbortError'
                        );
                    }
                }
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ grant: freshGrant })
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        const adapter = new CloudAdapter({
            assetId: 'asset-c64-abort-all',
            websiteBaseUrl: 'https://example.test'
        });

        const controllerA = new AbortController();
        const controllerB = new AbortController();

        const promiseA = adapter._ensureSaveGrant(50, controllerA.signal);
        const promiseB = adapter._ensureSaveGrant(50, controllerB.signal);

        // First caller aborts: fetch stays alive.
        controllerA.abort();
        await expect(promiseA).rejects.toMatchObject({ name: 'AbortError' });
        expect(fetchSignals[0]?.aborted).toBe(false);

        // Last remaining caller aborts: underlying fetch is aborted immediately.
        controllerB.abort();
        await expect(promiseB).rejects.toMatchObject({ name: 'AbortError' });
        expect(fetchSignals[0]?.aborted).toBe(true);
        expect(adapter._saveGrantInFlight).toBeNull();

        // A subsequent caller starts a clean new fetch even before the first
        // aborted fetch's gate settles.
        await expect(adapter._ensureSaveGrant(50)).resolves.toBeUndefined();
        expect(fetchSignals).toHaveLength(2);
        expect(adapter._saveGrant).toEqual(freshGrant);

        grantGate.resolve();
        await flushMicrotasks();
        adapter.disconnect();
    });
});
