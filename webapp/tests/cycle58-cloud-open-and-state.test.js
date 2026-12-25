/**
 * Cycle 58 unit tests:
 * - Speculative cloud open prefetch: mismatch abort, 45s TTL, and parallel glyphShardIds prefetch.
 * - CT-94 receipt-gated incremental `/pack` chunk streaming in CloudAdapterShardIo.
 * - Generation-fenced PropertiesUiUpdateState across resetForOpenedFontReplacement() in GlyphCanvas.
 */
const {
    startSpeculativeCloudOpenPrefetch,
    consumeSpeculativeCloudOpenPrefetch,
    SPECULATIVE_PREFETCH_TTL_MS
} = require('../js/filesystem-plugins/plugins/cloud-open-prefetch');
const { CloudAdapter } = require('../js/cloud-adapter');
const {
    PACK_MAGIC,
    PACK_FRAME_TYPE,
    concatBytes,
    encodePackFrame,
    encodePackShardFrame,
    encodePackEndFrame
} = require('../js/filesystem-plugins/cloud-shard-pack');
const { GlyphCanvas } = require('../js/glyph-canvas');

function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function encodeReceiptFrame(shardId, throughLogId) {
    const json = JSON.stringify({ shardId, throughLogId });
    const payload = Uint8Array.from(Array.from(json, (ch) => ch.charCodeAt(0)));
    return encodePackFrame({
        type: PACK_FRAME_TYPE.RECEIPT,
        shardId,
        payload
    });
}

describe('Cycle 58: cloud-open-prefetch mismatch abort, TTL, and glyphShardIds', () => {
    const originalFetch = global.fetch;
    const originalLocationSearch = window.location.search;

    afterEach(() => {
        global.fetch = originalFetch;
        jest.restoreAllMocks();
        // Clean up any leftover pendingPrefetch
        consumeSpeculativeCloudOpenPrefetch('__cleanup__');
        window.history.replaceState({}, '', originalLocationSearch || '/');
    });

    test('mismatching assetId aborts the pending prefetch AbortController and clears state', async () => {
        const signals = [];
        global.fetch = jest.fn((_url, init) => {
            if (init?.signal) signals.push(init.signal);
            return new Promise(() => {});
        });

        const entry = startSpeculativeCloudOpenPrefetch('asset-A');
        expect(entry).not.toBeNull();
        expect(signals.length).toBe(1);
        expect(signals[0].aborted).toBe(false);

        const mismatched = consumeSpeculativeCloudOpenPrefetch('asset-B');
        expect(mismatched).toBeNull();
        expect(signals[0].aborted).toBe(true);

        // Cleared so even the original assetId cannot consume it afterwards.
        expect(consumeSpeculativeCloudOpenPrefetch('asset-A')).toBeNull();
    });

    test('expired prefetch (> 45s TTL) aborts AbortController and returns null', async () => {
        const baseTime = 1_700_000_000_000;
        const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(baseTime);
        const signals = [];
        global.fetch = jest.fn((_url, init) => {
            if (init?.signal) signals.push(init.signal);
            return new Promise(() => {});
        });

        const entry = startSpeculativeCloudOpenPrefetch('asset-ttl');
        expect(entry).not.toBeNull();
        expect(signals[0].aborted).toBe(false);

        nowSpy.mockReturnValue(baseTime + SPECULATIVE_PREFETCH_TTL_MS + 1);
        const consumed = consumeSpeculativeCloudOpenPrefetch('asset-ttl');
        expect(consumed).toBeNull();
        expect(signals[0].aborted).toBe(true);
    });

    test('glyphShardIds triggers parallel glyphPackPromise hydration on full open and skips on ?sparse=true', async () => {
        const hydrateCalls = [];
        jest.spyOn(
            CloudAdapter.prototype,
            'hydrateDocumentSet'
        ).mockImplementation(async (_token, _roomUrl, documentIds) => {
            hydrateCalls.push([...documentIds]);
            const map = new Map();
            for (const id of documentIds) {
                map.set(id, new Uint8Array([1, 2, 3]));
            }
            return map;
        });
        jest.spyOn(CloudAdapter.prototype, 'hydratedLogId').mockReturnValue(17);

        global.fetch = jest.fn(async () => ({
            ok: true,
            status: 200,
            text: async () =>
                JSON.stringify({
                    token: 'tok-1',
                    roomUrl: 'https://rooms.example/room/1',
                    glyphShardIds: ['glyph:A', 'glyph:B']
                })
        }));

        const entry = startSpeculativeCloudOpenPrefetch('asset-glyphs');
        const glyphPack = await entry.glyphPackPromise;
        await entry.structuralPackPromise;

        expect(glyphPack).not.toBeNull();
        expect(glyphPack.requestedIds).toEqual(['glyph:A', 'glyph:B']);
        expect(Array.from(glyphPack.shards.keys())).toEqual([
            'glyph:A',
            'glyph:B'
        ]);
        expect(glyphPack.logIds.get('glyph:A')).toBe(17);
        expect(
            hydrateCalls.some((ids) => ids.length === 2 && ids[0] === 'glyph:A')
        ).toBe(true);

        // Now verify ?sparse=true skips glyphPackPromise
        consumeSpeculativeCloudOpenPrefetch('asset-glyphs');
        hydrateCalls.length = 0;
        window.history.replaceState({}, '', '/?sparse=true');

        const sparseEntry = startSpeculativeCloudOpenPrefetch('asset-sparse');
        const sparseGlyphPack = await sparseEntry.glyphPackPromise;
        await sparseEntry.structuralPackPromise;
        expect(sparseGlyphPack).toBeNull();
        expect(hydrateCalls.some((ids) => ids.includes('glyph:A'))).toBe(false);
    });
});

describe('Cycle 58: CT-94 receipt-gated incremental /pack streaming', () => {
    const originalFetch = global.fetch;

    afterEach(() => {
        global.fetch = originalFetch;
        jest.restoreAllMocks();
    });

    test('unreceipted shard on attempt 1 is NOT emitted to onBatchReady; attempt 2 receipted shard IS emitted with its throughLogId', async () => {
        const staleBytes = new Uint8Array([1, 2, 3, 4]);
        const freshBytes = new Uint8Array([9, 8, 7, 6]);
        let attempt = 0;

        global.fetch = jest.fn(async () => {
            attempt += 1;
            if (attempt === 1) {
                // Attempt 1 delivers SHARD bytes for glyph:A without a RECEIPT,
                // then drops mid-stream with a retryable network error.
                const partialChunk = concatBytes([
                    PACK_MAGIC,
                    encodePackShardFrame('glyph:A', staleBytes)
                ]);
                let step = 0;
                const body = {
                    getReader() {
                        return {
                            async read() {
                                step += 1;
                                if (step === 1) {
                                    return { done: false, value: partialChunk };
                                }
                                throw new TypeError('Failed to fetch');
                            },
                            cancel: async () => undefined,
                            releaseLock: () => undefined
                        };
                    }
                };
                return {
                    ok: true,
                    status: 200,
                    headers: {
                        get: (name) =>
                            name.toLowerCase() === 'content-type'
                                ? 'application/x-counterpunch-pack'
                                : null
                    },
                    body
                };
            }

            // Attempt 2 delivers fresh bytes + RECEIPT(throughLogId=42) + END.
            const fullPack = concatBytes([
                PACK_MAGIC,
                encodePackShardFrame('glyph:A', freshBytes),
                encodeReceiptFrame('glyph:A', 42),
                encodePackEndFrame(1)
            ]);
            let readOnce = false;
            const body = {
                getReader() {
                    return {
                        async read() {
                            if (!readOnce) {
                                readOnce = true;
                                return { done: false, value: fullPack };
                            }
                            return { done: true, value: undefined };
                        },
                        cancel: async () => undefined,
                        releaseLock: () => undefined
                    };
                }
            };
            return {
                ok: true,
                status: 200,
                headers: {
                    get: (name) =>
                        name.toLowerCase() === 'content-type'
                            ? 'application/x-counterpunch-pack'
                            : null
                },
                body
            };
        });

        const adapter = new CloudAdapter({
            assetId: 'asset-ct94',
            websiteBaseUrl: 'https://example.test'
        });

        const emittedChunks = [];
        const hydrated = await adapter.hydrateDocumentSet(
            'tok',
            'https://rooms.example/room/ct94',
            ['glyph:A'],
            {
                onBatchReady: (chunk) => {
                    emittedChunks.push(
                        new Map(
                            Array.from(chunk.entries()).map(([k, v]) => [
                                k,
                                Array.from(v)
                            ])
                        )
                    );
                }
            }
        );

        expect(attempt).toBe(2);
        // Attempt 1's stale bytes must NEVER have been emitted.
        expect(emittedChunks).toHaveLength(1);
        expect(emittedChunks[0].get('glyph:A')).toEqual([9, 8, 7, 6]);
        expect(Array.from(hydrated.get('glyph:A'))).toEqual([9, 8, 7, 6]);
        expect(adapter.hydratedLogId('glyph:A')).toBe(42);
    });
});

describe('Cycle 58: GlyphCanvas PropertiesUiUpdateState generation fence', () => {
    function createTestCanvas() {
        const canvas = Object.create(GlyphCanvas.prototype);
        const section = document.createElement('div');
        document.body.appendChild(section);
        canvas.propertiesSection = section;
        canvas.axesManager = null;
        canvas.featuresManager = null;
        canvas.textRunEditor = {
            selectedGlyphIndex: -1,
            shapedGlyphs: [],
            explicitGlyphTokens: [],
            intrinsicGlyphAdvances: new Map()
        };
        canvas.outlineEditor = {
            active: false,
            selectedDrawingId: null,
            glyphStack: '',
            currentGlyphName: null,
            drawingData: null,
            updateEditorTitleBar: jest.fn(),
            clearState: jest.fn(),
            clearDrawingSelectionStateCache: jest.fn(),
            getAuthoringGlyphName: jest.fn((n) => n),
            getAuthoringRootGlyphName: jest.fn(() => 'A'),
            prepareForGlyphSwitch: jest.fn(),
            onGlyphSelected: jest.fn()
        };
        canvas.endParagraphWidthHandleDrag = jest.fn();
        canvas.dispatchModeActivationEvent = jest.fn();
        canvas.render = jest.fn();
        canvas.updateComponentBreadcrumb = jest.fn();
        canvas.refreshPropertyPanelAndActiveDrawing = jest.fn();
        return { canvas, section };
    }

    afterEach(() => {
        document.body.innerHTML = '';
        jest.restoreAllMocks();
    });

    test('resetForOpenedFontReplacement invalidates in-flight updatePropertiesUI so it neither overwrites new font DOM nor corrupts mutex', async () => {
        const { canvas, section } = createTestCanvas();
        const oldFontDeferred = createDeferred();
        const newFontDeferred = createDeferred();
        let displayCall = 0;

        canvas.displayStationsList = jest.fn(async (container) => {
            displayCall += 1;
            const label = displayCall === 1 ? 'OLD_FONT' : 'NEW_FONT';
            if (displayCall === 1) {
                await oldFontDeferred.promise;
            } else {
                await newFontDeferred.promise;
            }
            const el = document.createElement('span');
            el.textContent = label;
            container.appendChild(el);
        });

        // Start old-font update and queue a coalesced follow-up.
        const oldUpdate = canvas.updatePropertiesUI();
        expect(canvas.isUpdatingPropertiesUI).toBe(true);
        await canvas.updatePropertiesUI({
            skipAutoSelectMatchingDrawing: true
        });

        // Font replacement bumps generation and resets state to idle.
        canvas.resetForOpenedFontReplacement();
        expect(canvas.isUpdatingPropertiesUI).toBe(false);

        // New font starts its own updatePropertiesUI.
        const newUpdate = canvas.updatePropertiesUI();
        expect(canvas.isUpdatingPropertiesUI).toBe(true);

        // Old font finishes mid-flight: must NOT touch DOM, must NOT flip
        // isUpdatingPropertiesUI to false, and must NOT drain stale pending update.
        oldFontDeferred.resolve();
        await oldUpdate;
        expect(section.textContent).toBe('');
        expect(canvas.isUpdatingPropertiesUI).toBe(true);
        expect(canvas.displayStationsList).toHaveBeenCalledTimes(2);

        // Now new font finishes cleanly.
        newFontDeferred.resolve();
        await newUpdate;
        expect(section.textContent).toBe('NEW_FONT');
        expect(canvas.isUpdatingPropertiesUI).toBe(false);
        expect(canvas.displayStationsList).toHaveBeenCalledTimes(2);
    });

    test('resetForOpenedFontReplacement fences syncEditModeGlyphAfterTextMutation after await', async () => {
        const { canvas } = createTestCanvas();
        const uiDeferred = createDeferred();
        canvas.outlineEditor.active = true;
        canvas.getCurrentGlyphName = jest.fn(() => 'B');
        canvas.getActiveEditModeRootGlyphName = jest.fn(() => 'A');
        canvas.updatePropertiesUI = jest.fn(() => uiDeferred.promise);

        const resyncPromise = canvas.syncEditModeGlyphAfterTextMutation();
        canvas.resetForOpenedFontReplacement();

        uiDeferred.resolve();
        await resyncPromise;

        expect(canvas.updateComponentBreadcrumb).not.toHaveBeenCalled();
        expect(
            canvas.refreshPropertyPanelAndActiveDrawing
        ).not.toHaveBeenCalled();
        expect(canvas.outlineEditor.onGlyphSelected).not.toHaveBeenCalled();
    });
});
