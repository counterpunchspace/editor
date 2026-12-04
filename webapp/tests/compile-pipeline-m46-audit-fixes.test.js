/**
 * Cycle 46 compile-pipeline audit fixes:
 *  - CM-1: `mirrorYjsUpdate` flushes a queued `scheduleReplaceWorkerDocument`
 *          checkpoint for the same `documentId` (`glyph:<id>` and `font-core`)
 *          before posting `applyYjsUpdate`, preventing terminal `ClockGapError`.
 *  - CM-2: `WorkerDocSyncChainState` replaces loose `pendingWorkerDocumentSync`
 *          + `pendingWorkerDocumentSyncCount` with an epoch-fenced discriminated
 *          union reset cleanly on `resetWorkerDocumentTracking()`.
 *  - CM-3: `fingerprintFontJsonParts` avoids concatenated copies;
 *          `compile-filter-host.ts` memoizes `drawingInkBounds` and caches
 *          parsed substitution closure rules until `invalidateCompileFilterCache()`.
 *  - CM-4: `fontc-worker.ts` decomposes `handleWorkerMessage` into typed
 *          dispatch maps + `runWorkerHandler` while preserving `CW-92` sync fast path.
 *  - CM-5: `get workerLoadedDocumentIds()` returns a defensive copy;
 *          `resetStoreFontJsonState()` resets `storeFontJsonState` to `idle`.
 */

const fs = require('fs');
const path = require('path');
const Y = require('yjs');

const { FontCompilation } = require('../js/font-compilation.ts');
const {
    fingerprintFontJson,
    fingerprintFontJsonParts
} = require('../js/font-json-fingerprint.ts');

function createSeededCompilation() {
    const fc = new FontCompilation({ connectInterpolation: false });
    const posted = [];
    const worker = {
        postMessage(message) {
            posted.push(message);
            queueMicrotask(() => {
                fc.handleWorkerMessage({
                    data: {
                        id: message.id,
                        type: message.type,
                        success: true,
                        result: JSON.stringify({
                            changedGlyphs: [],
                            changedLayerIds: []
                        })
                    }
                });
            });
        },
        terminate: jest.fn()
    };
    fc.worker = worker;
    fc.isInitialized = true;
    fc._workerDocCacheState = {
        kind: fc.workerDocCacheState.kind === 'ready' ? 'ready' : 'mutating',
        epoch: fc.workerDocCacheState.epoch,
        replaceEpoch: fc.workerDocCacheState.replaceEpoch,
        seeded: true,
        inFlight: 0,
        queuedMirrors: 0,
        loadedIds: fc.workerDocCacheState.loadedIds ?? new Set()
    };
    fc.setWorkerCacheDocumentReady(true);
    if (fc._workerDocCacheState.loadedIds) {
        fc._workerDocCacheState = {
            ...fc._workerDocCacheState,
            loadedIds: new Set(['font-core', 'glyph:a'])
        };
    }
    return { fc, posted };
}

function makeYjsDocState(key, value) {
    const doc = new Y.Doc();
    doc.getMap('glyph').set(key, value);
    return { doc, state: Y.encodeStateAsUpdate(doc) };
}

describe('Cycle 46 compile-pipeline audit fixes', () => {
    describe('CM-1: mirrorYjsUpdate flushes queued replace before applyYjsUpdate', () => {
        test('flushes queued replaceYdocDocuments before applyYjsUpdate for already-loaded glyph shard', async () => {
            const { fc, posted } = createSeededCompilation();
            const { doc, state: checkpointBytes } = makeYjsDocState('v', 1);
            const deltaDoc = new Y.Doc();
            Y.applyUpdate(deltaDoc, checkpointBytes);
            const svBefore = Y.encodeStateVector(deltaDoc);
            deltaDoc.getMap('glyph').set('v', 2);
            const updateBytes = Y.encodeStateAsUpdate(deltaDoc, svBefore);
            const latestWholeState = Y.encodeStateAsUpdate(deltaDoc);

            // Schedule a catch-up replace for already-loaded `glyph:a`, then
            // immediately mirror a dependent delta in the same turn.
            fc.scheduleReplaceWorkerDocument(
                'glyph:a',
                checkpointBytes,
                () => latestWholeState
            );
            await fc.mirrorYjsUpdate({
                documentId: 'glyph:a',
                update: updateBytes,
                changedGlyphs: ['a']
            });
            await fc.awaitWorkerDocumentReadyForCompile();

            const types = posted.map((m) => m.type);
            expect(types).toEqual(['replaceYdocDocuments', 'applyYjsUpdate']);
            expect(posted[0].documents).toHaveLength(1);
            expect(posted[0].documents[0].documentId).toBe('glyph:a');
            expect(posted[0].documents[0].state).toEqual(latestWholeState);
            expect(posted[1].documentId).toBe('glyph:a');
            // Queued replace was consumed so no duplicate replace runs on flush.
            expect(fc.hasQueuedWorkerDocumentReplace('glyph:a')).toBe(false);
            doc.destroy();
            deltaDoc.destroy();
        });

        test('flushes queued replaceYdocDocuments before applyYjsUpdate for font-core (merging update when no reader)', async () => {
            const { fc, posted } = createSeededCompilation();
            const { doc, state: checkpointBytes } = makeYjsDocState('k', 10);
            const deltaDoc = new Y.Doc();
            Y.applyUpdate(deltaDoc, checkpointBytes);
            const svBefore = Y.encodeStateVector(deltaDoc);
            deltaDoc.getMap('glyph').set('k', 20);
            const updateBytes = Y.encodeStateAsUpdate(deltaDoc, svBefore);

            fc.scheduleReplaceWorkerDocument('font-core', checkpointBytes);
            await fc.mirrorYjsUpdate({
                documentId: 'font-core',
                update: updateBytes,
                nonGlyphChangeHints: ['masters']
            });
            await fc.awaitWorkerDocumentReadyForCompile();

            const types = posted.map((m) => m.type);
            expect(types).toEqual(['replaceYdocDocuments', 'applyYjsUpdate']);
            expect(posted[0].documents[0].documentId).toBe('font-core');
            // Verify the merged replace bytes contain both the checkpoint and update.
            const verifyDoc = new Y.Doc();
            Y.applyUpdate(verifyDoc, posted[0].documents[0].state);
            expect(verifyDoc.getMap('glyph').get('k')).toBe(20);
            doc.destroy();
            deltaDoc.destroy();
            verifyDoc.destroy();
        });
    });

    describe('CM-2: WorkerDocSyncChainState epoch fencing and reset', () => {
        test('resetWorkerDocumentTracking clears failed sync chain and fences stale-epoch settlements', async () => {
            const fc = new FontCompilation({ connectInterpolation: false });
            expect(fc.docSyncChainState).toEqual({ kind: 'idle', epoch: 0 });
            expect(fc.hasPendingWorkerDocumentSync()).toBe(false);

            // Track a sync that rejects in epoch 0.
            let rejectStale;
            const stalePromise = new Promise((_, reject) => {
                rejectStale = reject;
            });
            fc.trackWorkerDocumentSync(stalePromise);
            expect(fc.docSyncChainState.kind).toBe('syncing');
            expect(
                fc.docSyncChainState.kind === 'syncing'
                    ? fc.docSyncChainState.pendingCount
                    : 0
            ).toBe(1);

            rejectStale(new Error('epoch-0 failure'));
            await expect(fc.awaitWorkerDocumentSync()).rejects.toThrow(
                'epoch-0 failure'
            );
            expect(fc.docSyncChainState.kind).toBe('failed');
            expect(
                fc.docSyncChainState.kind === 'syncing'
                    ? fc.docSyncChainState.pendingCount
                    : 0
            ).toBe(0);

            // Resetting worker tracking advances epoch and returns sync chain to idle.
            fc.resetWorkerDocumentTracking();
            expect(fc.docSyncChainState).toEqual({ kind: 'idle', epoch: 1 });
            await expect(fc.awaitWorkerDocumentSync()).resolves.toBeUndefined();

            // A stale in-flight sync from epoch 1 settling after epoch 2 reset
            // must not decrement epoch 2's active count or poison epoch 2's chain.
            let resolveEpoch1;
            const epoch1Promise = new Promise((resolve) => {
                resolveEpoch1 = resolve;
            });
            fc.trackWorkerDocumentSync(epoch1Promise);
            expect(
                fc.docSyncChainState.kind === 'syncing'
                    ? fc.docSyncChainState.pendingCount
                    : 0
            ).toBe(1);

            fc.resetWorkerDocumentTracking();
            expect(fc.docSyncChainState).toEqual({ kind: 'idle', epoch: 2 });

            let resolveEpoch2;
            const epoch2Promise = new Promise((resolve) => {
                resolveEpoch2 = resolve;
            });
            fc.trackWorkerDocumentSync(epoch2Promise);
            expect(
                fc.docSyncChainState.kind === 'syncing'
                    ? fc.docSyncChainState.pendingCount
                    : 0
            ).toBe(1);

            resolveEpoch1();
            await Promise.resolve();
            await Promise.resolve();
            // Epoch 2 still has 1 pending sync.
            expect(
                fc.docSyncChainState.kind === 'syncing'
                    ? fc.docSyncChainState.pendingCount
                    : 0
            ).toBe(1);
            expect(fc.docSyncChainState.kind).toBe('syncing');

            resolveEpoch2();
            await fc.awaitWorkerDocumentSync();
            expect(
                fc.docSyncChainState.kind === 'syncing'
                    ? fc.docSyncChainState.pendingCount
                    : 0
            ).toBe(0);
            expect(fc.docSyncChainState).toEqual({ kind: 'idle', epoch: 2 });
        });
    });

    describe('CM-3: fingerprintFontJsonParts + compile-filter-host memoization', () => {
        test('fingerprintFontJsonParts produces identical hashes to fingerprintFontJson on joined strings', () => {
            const parts = [
                'de.yanone.harakat,other',
                '\u001f',
                '{"a":1,"b":"عربي"}'
            ];
            expect(fingerprintFontJsonParts(parts)).toBe(
                fingerprintFontJson(parts.join(''))
            );
            expect(fingerprintFontJsonParts([''])).toBe(
                fingerprintFontJson('')
            );
            expect(fingerprintFontJsonParts([])).toBe(fingerprintFontJson(''));
        });

        test('prepareCompileFilters memoizes identity/translated drawingInkBounds and caches substitution rules', async () => {
            jest.resetModules();
            let runCount = 0;
            const capturedPayloads = [];
            window.pyodide = {
                globals: {
                    has: (name) =>
                        name === '_cp_compile_filters_discover' ||
                        name === '_cp_compile_filters_run'
                },
                runPythonAsync: async (code) => {
                    if (code.includes('_cp_compile_filters_discover')) {
                        return JSON.stringify([
                            {
                                id: 'de.yanone.harakat',
                                name: 'Harakat',
                                description: '',
                                hasDrawing: false,
                                hasPropagated: false,
                                hasFont: true,
                                hasSetup: false,
                                hasTakedown: false,
                                hasGuide: false
                            }
                        ]);
                    }
                    runCount += 1;
                    const match = code.match(
                        /_cp_compile_filters_run\(([\s\S]*)\)$/
                    );
                    capturedPayloads.push(JSON.parse(JSON.parse(match[1])));
                    return JSON.stringify({
                        drawings: {},
                        features: 'pos mark 0;'
                    });
                }
            };

            let sharedComponentNodeReads = 0;
            const sharedDotNodes = [
                {
                    get x() {
                        return 0;
                    },
                    get y() {
                        sharedComponentNodeReads += 1;
                        return 100;
                    }
                },
                {
                    get x() {
                        return 50;
                    },
                    get y() {
                        sharedComponentNodeReads += 1;
                        return 140;
                    }
                }
            ];
            const font = {
                upm: 1000,
                stations: [{ id: 'm0', name: 'Regular' }],
                axes: [],
                features: {
                    features: [
                        ['ccmp', { code: 'sub fatha-ar by fatha-ar.alt;' }]
                    ]
                },
                format_specific: {
                    'com.counterpunch.compile-filters': [
                        { id: 'de.yanone.harakat', active: true }
                    ]
                },
                glyphs: [
                    {
                        name: 'dot',
                        exported: true,
                        codepoints: [],
                        drawings: [
                            {
                                id: 'l-dot',
                                station: { master: 'm0' },
                                anchors: [],
                                data: { shapes: [{ nodes: sharedDotNodes }] }
                            }
                        ]
                    },
                    {
                        name: 'fatha-ar',
                        exported: true,
                        codepoints: [0x064e],
                        drawings: [
                            {
                                id: 'l-fatha',
                                station: { master: 'm0' },
                                anchors: [{ name: '_top', x: 0, y: 0 }],
                                data: {
                                    shapes: [
                                        {
                                            reference: 'dot',
                                            transform: [1, 0, 0, 1, 0, 20]
                                        },
                                        {
                                            reference: 'dot',
                                            transform: [1, 0, 0, 1, 30, 50]
                                        }
                                    ]
                                }
                            }
                        ]
                    },
                    {
                        name: 'fatha-ar.alt',
                        exported: true,
                        codepoints: [0x064e],
                        drawings: [
                            {
                                id: 'l-fatha-alt',
                                station: { master: 'm0' },
                                anchors: [{ name: '_top', x: 0, y: 0 }],
                                data: {
                                    shapes: [
                                        {
                                            reference: 'dot',
                                            transform: [1, 0, 0, 1, 0, 10]
                                        }
                                    ]
                                }
                            }
                        ]
                    }
                ]
            };
            window.currentFontModel = font;

            const host = require('../js/compile-filter-host.ts');
            host.invalidateCompileFilterCache();
            await host.discoverCompileFilters();

            const first = await host.prepareCompileFilters(['fatha-ar']);
            expect(first.features).toBe('pos mark 0;');
            expect(runCount).toBe(1);
            // `dot` was referenced 3 times across `fatha-ar` (2x) and
            // `fatha-ar.alt` (1x), but memoized after the first walk (2 nodes).
            expect(sharedComponentNodeReads).toBe(2);
            const fathaPayload = capturedPayloads[0].font.glyphs.find(
                (g) => g.name === 'fatha-ar'
            );
            expect(fathaPayload.layers[0].yMin).toBe(120);
            expect(fathaPayload.layers[0].yMax).toBe(190);

            // Second call with identical state hits warm compileFilterCacheState.
            const second = await host.prepareCompileFilters(['fatha-ar']);
            expect(second.features).toBe('pos mark 0;');
            expect(runCount).toBe(1);

            delete window.pyodide;
            delete window.currentFontModel;
        });
    });

    describe('CM-4: fontc-worker.ts typed dispatch tables + runWorkerHandler', () => {
        test('fontc-worker.ts uses PRE_INIT_HANDLERS, AUTO_INIT_HANDLERS, and runWorkerHandler', () => {
            const workerSrc = fs.readFileSync(
                path.join(__dirname, '../js/fontc-worker.ts'),
                'utf8'
            );
            expect(workerSrc).toContain('function runWorkerHandler(');
            expect(workerSrc).toContain('const PRE_INIT_HANDLERS:');
            expect(workerSrc).toContain('const AUTO_INIT_HANDLERS:');
            // Synchronous fast path checks for thenable rather than unconditionally awaiting.
            expect(workerSrc).toContain(
                "typeof (result as Promise<void>).then === 'function'"
            );
        });
    });

    describe('CM-5: resetStoreFontJsonState', () => {
        test('resetStoreFontJsonState resets storing/stored states to idle', () => {
            const fc = new FontCompilation({ connectInterpolation: false });
            fc._storeFontJsonState = {
                kind: 'stored',
                fingerprint: 'fp:12:abc'
            };
            expect(fc.storeFontJsonState.kind).toBe('stored');

            fc.resetStoreFontJsonState();
            expect(fc.storeFontJsonState).toEqual({ kind: 'idle' });
        });
    });
});
