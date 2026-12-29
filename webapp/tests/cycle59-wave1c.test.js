/**
 * Cycle 59 Wave 1C unit tests:
 * 1. `purpose: 'compile'` sparse hydration preserves UI-hydrated working glyphs
 *    and their reverse dependents (including when queued behind `purpose: 'ui'`).
 * 2. `cloud-open-prefetch.ts` aborts `glyphPackPromise` when aborted before
 *    structural pack settles, and streams `/pack` chunks incrementally via
 *    `subscribeGlyphBatches` (both pre-buffered and live).
 * 3. `FontManager` `ExternalReloadState` generation-fenced retry timer and
 *    font-switch reset, and `PreviewOverlayState` `clearPreviewOverlays()`
 *    invalidation of stale async non-fused staging.
 */
const Y = require('yjs');
const { hydratedShards } = require('./helpers/hydrated-shards');
const {
    CloudPlugin
} = require('../js/filesystem-plugins/plugins/cloud-plugin');
const {
    startSpeculativeCloudOpenPrefetch,
    consumeSpeculativeCloudOpenPrefetch
} = require('../js/filesystem-plugins/plugins/cloud-open-prefetch');
const { CloudAdapter } = require('../js/cloud-adapter');
const { toYType } = require('../js/change-bridge-ydoc');
const {
    FONT_CORE_DOCUMENT_ID,
    glyphDocumentId
} = require('../js/filesystem-plugins/cloud-document-set');
const {
    SPARSE_RESIDENT_GLYPH_BUDGET
} = require('../js/filesystem-plugins/cloud-shard-limits');
const fontManager = require('../js/font-manager').default;
const { fontCompilation } = require('../js/font-compilation');

function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function encodeGlyphShard(glyph) {
    const doc = new Y.Doc({ gc: false });
    doc.transact(() => {
        const root = doc.getMap('glyph');
        for (const [key, value] of Object.entries(glyph)) {
            root.set(key, toYType(value));
        }
    });
    return Y.encodeStateAsUpdate(doc);
}

describe('Cycle 59 Wave 1C: compile-purpose sparse hydration preserves UI reverse dependents', () => {
    const originalBridge = window.patchSyncEngine;
    const originalWindowSync = window.windowSync;
    const originalGlyphCanvas = window.glyphCanvas;

    afterEach(() => {
        window.patchSyncEngine = originalBridge;
        window.windowSync = originalWindowSync;
        window.glyphCanvas = originalGlyphCanvas;
        jest.restoreAllMocks();
    });

    test('queued purpose:compile pass after purpose:ui never evicts UI-hydrated working glyphs or reverse dependents', async () => {
        const glyphs = {
            'O': {
                id: 'g-O',
                name: 'O',
                codepoints: [0x4f],
                layers: [{ id: 'm1', width: 700, shapes: [] }]
            },
            'copyright': {
                id: 'g-copyright',
                name: 'copyright',
                codepoints: [0xa9],
                layers: [
                    {
                        id: 'm1',
                        width: 700,
                        shapes: [
                            { reference: 'O', transform: [1, 0, 0, 1, 0, 0] }
                        ]
                    }
                ]
            },
            'zero.circled': {
                id: 'g-zero-circled',
                name: 'zero.circled',
                codepoints: [],
                layers: [
                    {
                        id: 'm1',
                        width: 700,
                        shapes: [
                            { reference: 'O', transform: [1, 0, 0, 1, 0, 0] }
                        ]
                    }
                ]
            },
            'A': {
                id: 'g-A',
                name: 'A',
                codepoints: [0x41],
                layers: [{ id: 'm1', width: 600, shapes: [] }]
            }
        };

        const shardBytesByDocId = new Map();
        for (const g of Object.values(glyphs)) {
            shardBytesByDocId.set(glyphDocumentId(g.id), encodeGlyphShard(g));
        }

        const coreJson = {
            upm: 1000,
            masters: [{ id: 'm1', name: 'Regular', location: {} }],
            glyphs: [],
            format_specific: {
                'com.counterpunch.cloud': {
                    schemaVersion: 1,
                    glyphCatalog: {
                        'g-O': {
                            glyphId: 'g-O',
                            name: 'O',
                            codepoints: [0x4f]
                        },
                        'g-copyright': {
                            glyphId: 'g-copyright',
                            name: 'copyright',
                            codepoints: [0xa9],
                            componentIds: ['g-O']
                        },
                        'g-zero-circled': {
                            glyphId: 'g-zero-circled',
                            name: 'zero.circled',
                            codepoints: [],
                            componentIds: ['g-O']
                        },
                        'g-A': {
                            glyphId: 'g-A',
                            name: 'A',
                            codepoints: [0x41]
                        }
                    }
                }
            }
        };

        const depsDoc = new Y.Doc();
        depsDoc.transact(() => {
            const depsMap = depsDoc.getMap('deps');
            depsMap.set('g-copyright', { 'g-O': 'component' });
            depsMap.set('g-zero-circled', { 'g-O': 'component' });
        });

        const liveDocs = new Map();
        let workingGlyphIds = [];
        const unloadCalls = [];

        const bridge = {
            depsDoc,
            hasSparseWorkingSet: () => true,
            listSparseWorkingGlyphIds: () => [...workingGlyphIds],
            replaceSparseWorkingGlyphIds: jest.fn((nextIds) => {
                workingGlyphIds = [...nextIds];
            }),
            listLiveGlyphDocumentIds: () => [...liveDocs.keys()],
            hasResidentGlyphDocument: (docId) => liveDocs.has(docId),
            getDocumentInstance: (docId) => liveDocs.get(docId) || null,
            applyDocumentCatchUp: jest.fn((docId, bytes) => {
                let doc = liveDocs.get(docId);
                if (!doc) {
                    doc = new Y.Doc({ gc: false });
                    liveDocs.set(docId, doc);
                }
                Y.applyUpdate(doc, bytes);
                return true;
            }),
            unloadCleanGlyphDocuments: jest.fn((keepIds) => {
                const keep = new Set(keepIds);
                unloadCalls.push([...keepIds]);
                const unloaded = [];
                for (const docId of [...liveDocs.keys()]) {
                    const gid = docId.slice('glyph:'.length);
                    if (!keep.has(gid)) {
                        liveDocs.delete(docId);
                        unloaded.push(gid);
                    }
                }
                return unloaded;
            }),
            isDeletedGlyphDocument: () => false,
            isTombstonedGlyphDocument: () => false,
            isEmptyGlyphDocument: () => false,
            isDeletedEmptyGlyphShard: () => false,
            encodeDocumentState: (docId) => {
                const doc = liveDocs.get(docId);
                return doc ? Y.encodeStateAsUpdate(doc) : null;
            },
            beginDeferredAfterSync: jest.fn(),
            endDeferredAfterSync: jest.fn(),
            refreshOwnedCatalogFromYDoc: jest.fn(),
            setDocumentLogCursor: jest.fn(),
            getDocumentLogCursor: () => null
        };

        window.patchSyncEngine = bridge;
        window.windowSync = { hasLinkedPeers: () => false };
        window.glyphCanvas = {
            outlineEditor: { active: false },
            getCurrentGlyphName: () => null
        };

        const plugin = new CloudPlugin();
        jest.spyOn(plugin, 'activeAssetId', 'get').mockReturnValue(
            'asset-sparse-compile'
        );
        plugin._liveSession = {
            getReusableCredentials: () => ({
                token: 'tok',
                roomUrl: 'https://rooms.test/asset-sparse-compile'
            }),
            getRetainedGlyphIds: () => []
        };
        jest.spyOn(plugin, '_shallowFontJsonForGlyphs').mockReturnValue(
            coreJson
        );

        const uiFetchGate = createDeferred();
        let fetchIndex = 0;
        jest.spyOn(
            CloudAdapter.prototype,
            'hydrateDocumentSet'
        ).mockImplementation(async (_token, _roomUrl, documentIds) => {
            fetchIndex += 1;
            if (fetchIndex === 1) {
                await uiFetchGate.promise;
            }
            const out = new Map();
            for (const docId of documentIds) {
                const bytes = shardBytesByDocId.get(docId);
                if (bytes) out.set(docId, bytes);
            }
            return hydratedShards(out);
        });

        // Start a `purpose: 'ui'` hydration for `O` (whose reverse closure
        // includes `copyright` and `zero.circled`), and queue a `purpose: 'compile'`
        // hydration for `A` right behind it inside the same promise.
        const uiPromise = plugin.ensureSparseHydration({
            glyphNames: ['O'],
            purpose: 'ui'
        });
        const compilePromise = plugin.ensureSparseHydration({
            glyphNames: ['A'],
            purpose: 'compile'
        });

        uiFetchGate.resolve();
        await Promise.all([uiPromise, compilePromise]);

        // Every UI-hydrated working glyph and reverse dependent must remain in
        // both the working set and live Y.Docs after the queued compile pass.
        expect(workingGlyphIds).toEqual(
            expect.arrayContaining([
                'g-O',
                'g-copyright',
                'g-zero-circled',
                'g-A'
            ])
        );
        expect(liveDocs.has(glyphDocumentId('g-O'))).toBe(true);
        expect(liveDocs.has(glyphDocumentId('g-copyright'))).toBe(true);
        expect(liveDocs.has(glyphDocumentId('g-zero-circled'))).toBe(true);
        expect(liveDocs.has(glyphDocumentId('g-A'))).toBe(true);

        // Specifically verify the compile pass's unloadCleanGlyphDocuments call
        // kept all UI-hydrated reverse dependents.
        const lastUnloadKeepIds = unloadCalls[unloadCalls.length - 1];
        expect(lastUnloadKeepIds).toEqual(
            expect.arrayContaining([
                'g-O',
                'g-copyright',
                'g-zero-circled',
                'g-A'
            ])
        );
    });

    // PM-31: the compile of a long text needs more glyphs than the budget. It
    // unloaded those that an edit had asked for just before, so that the edit
    // was refused.
    test.each([
        ['a queued compile', 'compile'],
        ['a queued ui', 'ui'],
        ['a compile that the end of the hydration starts', null]
    ])(
        '%s pass over the whole budget keeps the glyphs that an edit waits for',
        async (_name, purpose) => {
            const glyphCatalog = {};
            const shards = new Map();
            const liveDocs = new Map();
            const add = (id, name, base) => {
                glyphCatalog[id] = {
                    glyphId: id,
                    name,
                    codepoints: [],
                    ...(base ? { componentIds: [base.id] } : {})
                };
                const shapes = base
                    ? [{ reference: base.name, transform: [1, 0, 0, 1, 0, 0] }]
                    : [];
                shards.set(
                    glyphDocumentId(id),
                    encodeGlyphShard({
                        id,
                        name,
                        codepoints: [],
                        layers: [{ id: 'm1', width: 600, shapes }]
                    })
                );
            };
            add('g-P', 'P');
            add('g-peso', 'peso', { id: 'g-P', name: 'P' });
            const textNames = [];
            for (let i = 0; i <= SPARSE_RESIDENT_GLYPH_BUDGET; i++) {
                add(`g-${i}`, `text_${i}`);
                textNames.push(`text_${i}`);
            }
            const depsDoc = new Y.Doc();
            depsDoc.getMap('deps').set('g-peso', { 'g-P': 'component' });

            let working = [];
            const load = (documentId, bytes) => {
                const doc = new Y.Doc({ gc: false });
                Y.applyUpdate(doc, bytes);
                liveDocs.set(documentId, doc);
                return true;
            };
            window.patchSyncEngine = {
                depsDoc,
                hasSparseWorkingSet: () => true,
                listSparseWorkingGlyphIds: () => [...working],
                replaceSparseWorkingGlyphIds: (ids) => {
                    working = [...ids];
                },
                listSparseEditGlyphIds: (names) =>
                    [...names].includes('P') ? ['g-P', 'g-peso'] : [],
                listLiveGlyphDocumentIds: () => [...liveDocs.keys()],
                hasResidentGlyphDocument: (id) => liveDocs.has(id),
                getDocumentInstance: (id) => liveDocs.get(id) || null,
                applyDocumentCatchUp: load,
                unloadCleanGlyphDocuments: (keepIds) => {
                    const keep = new Set([...keepIds].map(glyphDocumentId));
                    const gone = [...liveDocs.keys()].filter(
                        (id) => !keep.has(id)
                    );
                    for (const id of gone) liveDocs.delete(id);
                    return gone;
                },
                encodeDocumentState: () => null,
                setDocumentLogCursor: () => {},
                getDocumentLogCursor: () => null
            };
            window.windowSync = { hasLinkedPeers: () => false };
            window.glyphCanvas = {
                outlineEditor: { active: false },
                getCurrentGlyphName: () => null
            };
            const plugin = new CloudPlugin();
            jest.spyOn(plugin, 'activeAssetId', 'get').mockReturnValue('a');
            plugin._liveSession = {
                getReusableCredentials: () => ({
                    token: 'tok',
                    roomUrl: 'https://rooms.test/a'
                }),
                getRetainedGlyphIds: () => []
            };
            jest.spyOn(plugin, '_shallowFontJsonForGlyphs').mockReturnValue({
                upm: 1000,
                masters: [{ id: 'm1', name: 'Regular', location: {} }],
                glyphs: [],
                format_specific: {
                    'com.counterpunch.cloud': { schemaVersion: 1, glyphCatalog }
                }
            });
            jest.spyOn(
                CloudAdapter.prototype,
                'hydrateDocumentSet'
            ).mockImplementation(async (_token, _roomUrl, ids) =>
                hydratedShards(ids.map((id) => [id, shards.get(id)]))
            );

            const edit = plugin.ensureSparseHydration({
                glyphNames: ['P'],
                purpose: 'ui'
            });
            const compileText = () =>
                plugin.ensureSparseHydration({
                    glyphNames: textNames,
                    purpose: purpose ?? 'compile'
                });
            let text = null;
            if (purpose) text = compileText();
            else {
                // All of the text is there, so that the pass has no fetch to
                // wait for.
                for (const id of shards.keys()) load(id, shards.get(id));
                window.addEventListener(
                    'fontModelSync',
                    () => (text = compileText()),
                    { once: true }
                );
            }
            await edit;
            // The edit waits behind the font manager and other callers.
            for (let i = 0; i < 10; i++) await Promise.resolve();
            expect(liveDocs.has('glyph:g-P')).toBe(true);
            expect(liveDocs.has('glyph:g-peso')).toBe(true);
            expect(working).toEqual(expect.arrayContaining(['g-P', 'g-peso']));
            expect(text).not.toBeNull();
            await text;
            await new Promise((resolve) => setTimeout(resolve));

            // Nobody waits for an edit any more.
            await plugin.ensureSparseHydration({
                glyphNames: textNames,
                purpose: 'compile'
            });
            expect(liveDocs.has('glyph:g-peso')).toBe(false);
        }
    );

    test('purpose:compile respects SPARSE_RESIDENT_GLYPH_BUDGET while always keeping active outline editor glyph', async () => {
        const totalPrevious = SPARSE_RESIDENT_GLYPH_BUDGET + 25;
        const glyphCatalog = {};
        const shardBytesByDocId = new Map();
        const liveDocs = new Map();
        const previousWorkingIds = [];

        for (let i = 0; i < totalPrevious; i++) {
            const id = `g-${i}`;
            const name = i === totalPrevious - 1 ? 'EditorGlyph' : `glyph_${i}`;
            glyphCatalog[id] = { glyphId: id, name, codepoints: [] };
            const bytes = encodeGlyphShard({
                id,
                name,
                codepoints: [],
                layers: [{ id: 'm1', width: 500, shapes: [] }]
            });
            shardBytesByDocId.set(glyphDocumentId(id), bytes);
            const doc = new Y.Doc({ gc: false });
            Y.applyUpdate(doc, bytes);
            liveDocs.set(glyphDocumentId(id), doc);
            previousWorkingIds.push(id);
        }

        // Add a fresh compile target glyph `CompileTarget`
        glyphCatalog['g-compile'] = {
            glyphId: 'g-compile',
            name: 'CompileTarget',
            codepoints: []
        };
        shardBytesByDocId.set(
            glyphDocumentId('g-compile'),
            encodeGlyphShard({
                id: 'g-compile',
                name: 'CompileTarget',
                codepoints: [],
                layers: [{ id: 'm1', width: 600, shapes: [] }]
            })
        );

        const coreJson = {
            upm: 1000,
            masters: [{ id: 'm1', name: 'Regular', location: {} }],
            glyphs: [],
            format_specific: {
                'com.counterpunch.cloud': {
                    schemaVersion: 1,
                    glyphCatalog
                }
            }
        };

        let workingGlyphIds = [...previousWorkingIds];
        const bridge = {
            depsDoc: new Y.Doc(),
            hasSparseWorkingSet: () => true,
            listSparseWorkingGlyphIds: () => [...workingGlyphIds],
            replaceSparseWorkingGlyphIds: jest.fn((nextIds) => {
                workingGlyphIds = [...nextIds];
            }),
            listLiveGlyphDocumentIds: () => [...liveDocs.keys()],
            hasResidentGlyphDocument: (docId) => liveDocs.has(docId),
            getDocumentInstance: (docId) => liveDocs.get(docId) || null,
            applyDocumentCatchUp: jest.fn((docId, bytes) => {
                const doc = new Y.Doc({ gc: false });
                Y.applyUpdate(doc, bytes);
                liveDocs.set(docId, doc);
                return true;
            }),
            unloadCleanGlyphDocuments: jest.fn(() => []),
            isDeletedGlyphDocument: () => false,
            isTombstonedGlyphDocument: () => false,
            isEmptyGlyphDocument: () => false,
            isDeletedEmptyGlyphShard: () => false,
            encodeDocumentState: () => null,
            beginDeferredAfterSync: jest.fn(),
            endDeferredAfterSync: jest.fn(),
            refreshOwnedCatalogFromYDoc: jest.fn(),
            setDocumentLogCursor: jest.fn(),
            getDocumentLogCursor: () => null
        };

        window.patchSyncEngine = bridge;
        window.windowSync = { hasLinkedPeers: () => false };
        window.glyphCanvas = {
            outlineEditor: { active: true, currentGlyphName: 'EditorGlyph' },
            getCurrentGlyphName: () => 'EditorGlyph'
        };

        const plugin = new CloudPlugin();
        jest.spyOn(plugin, 'activeAssetId', 'get').mockReturnValue(
            'asset-budget'
        );
        plugin._liveSession = {
            getReusableCredentials: () => ({
                token: 'tok',
                roomUrl: 'https://rooms.test/asset-budget'
            }),
            getRetainedGlyphIds: () => []
        };
        jest.spyOn(plugin, '_shallowFontJsonForGlyphs').mockReturnValue(
            coreJson
        );
        jest.spyOn(
            CloudAdapter.prototype,
            'hydrateDocumentSet'
        ).mockImplementation(async (_token, _roomUrl, documentIds) => {
            const out = new Map();
            for (const docId of documentIds) {
                const bytes = shardBytesByDocId.get(docId);
                if (bytes) out.set(docId, bytes);
            }
            return hydratedShards(out);
        });

        await plugin.ensureSparseHydration({
            glyphNames: ['CompileTarget'],
            purpose: 'compile'
        });

        // Bounded by SPARSE_RESIDENT_GLYPH_BUDGET while preserving both
        // CompileTarget and the active EditorGlyph (which was at the tail).
        expect(workingGlyphIds.length).toBeLessThanOrEqual(
            SPARSE_RESIDENT_GLYPH_BUDGET
        );
        expect(workingGlyphIds).toContain('g-compile');
        expect(workingGlyphIds).toContain(`g-${totalPrevious - 1}`);
    });
});

describe('Cycle 59 Wave 1C: cloud-open-prefetch abort & incremental onBatchReady streaming', () => {
    const originalFetch = global.fetch;

    afterEach(() => {
        global.fetch = originalFetch;
        jest.restoreAllMocks();
        consumeSpeculativeCloudOpenPrefetch('__cleanup__');
    });

    test('abort() before structuralPackPromise settles prevents glyphPackPromise from starting a glyph /pack fetch', async () => {
        const structuralGate = createDeferred();
        const hydrateCalls = [];

        global.fetch = jest.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                token: 'tok-abort',
                roomUrl: 'https://rooms.test/asset-abort',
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
            return new Map();
        });

        const entry = startSpeculativeCloudOpenPrefetch('asset-abort');
        await entry.roomTokenPromise;

        // Abort while structuralPackPromise is still in flight (e.g. fallback
        // or empty-core abort).
        entry.abort();
        structuralGate.reject(new Error('structural failed'));

        const glyphResult = await entry.glyphPackPromise;
        expect(glyphResult).toBeNull();
        // Only the structural pack was called; glyph pack never started.
        expect(hydrateCalls).toHaveLength(1);
        expect(hydrateCalls[0]).toContain(FONT_CORE_DOCUMENT_ID);
    });

    test('subscribeGlyphBatches delivers buffered chunks immediately and streams subsequent chunks live', async () => {
        const batch2Gate = createDeferred();
        const delivered = [];

        global.fetch = jest.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                token: 'tok-stream',
                roomUrl: 'https://rooms.test/asset-stream',
                glyphShardIds: ['glyph:g1', 'glyph:g2', 'glyph:g3']
            })
        }));

        jest.spyOn(
            CloudAdapter.prototype,
            'hydrateDocumentSet'
        ).mockImplementation(async (_token, _roomUrl, documentIds, options) => {
            if (documentIds.includes(FONT_CORE_DOCUMENT_ID)) {
                return hydratedShards([
                    [FONT_CORE_DOCUMENT_ID, new Uint8Array([1])]
                ]);
            }
            const chunk1 = hydratedShards(
                [['glyph:g1', new Uint8Array([10])]],
                { 'glyph:g1': 11 }
            );
            options?.onBatchReady?.(chunk1, ['glyph:g1'], 0);

            await batch2Gate.promise;

            const chunk2 = hydratedShards(
                [
                    ['glyph:g2', new Uint8Array([20])],
                    ['glyph:g3', new Uint8Array([30])]
                ],
                { 'glyph:g2': 22, 'glyph:g3': 33 }
            );
            options?.onBatchReady?.(chunk2, ['glyph:g2', 'glyph:g3'], 1);

            return new Map([...chunk1, ...chunk2]);
        });

        const entry = startSpeculativeCloudOpenPrefetch('asset-stream');
        await entry.structuralPackPromise;
        // Let glyphPackPromise run through chunk1 before subscribing.
        await Promise.resolve();
        await Promise.resolve();

        const unsubscribe = entry.subscribeGlyphBatches((batch) => {
            delivered.push({
                ids: [...batch.keys()],
                logIds: Object.fromEntries(
                    [...batch].map(([id, shard]) => [id, shard.logId])
                )
            });
        });

        // Pre-buffered chunk1 delivered synchronously upon subscribe.
        expect(delivered).toEqual([
            { ids: ['glyph:g1'], logIds: { 'glyph:g1': 11 } }
        ]);

        // Now release chunk2 — delivered live before glyphPackPromise settles.
        batch2Gate.resolve();
        const result = await entry.glyphPackPromise;
        unsubscribe();

        expect(delivered).toEqual([
            { ids: ['glyph:g1'], logIds: { 'glyph:g1': 11 } },
            {
                ids: ['glyph:g2', 'glyph:g3'],
                logIds: { 'glyph:g2': 22, 'glyph:g3': 33 }
            }
        ]);
        expect(result.shards.size).toBe(3);
    });
});

describe('Cycle 59 Wave 1C: FontManager ExternalReloadState & PreviewOverlayState', () => {
    afterEach(() => {
        fontManager.resetExternalReloadState();
        fontManager.clearPendingFusedPreviewOverlay();
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    test('ExternalReloadState generation fence cancels pending retry timer and blocks stale queued changes on font switch', async () => {
        jest.useFakeTimers();
        const processSpy = jest
            .spyOn(fontManager, 'processExternalSourceChanges')
            .mockResolvedValue(undefined);

        const initialGen = fontManager.externalReloadState.generation;
        const retryCallback = jest.fn();
        const timer = setTimeout(retryCallback, 250);
        fontManager._externalReloadState = {
            kind: 'processing-changes',
            generation: initialGen,
            queueTail: Promise.resolve(),
            pendingPaths: new Set(['/fonts/old.glyphs']),
            retryTimer: timer
        };

        // Queue a change under the old generation, then immediately switch fonts
        // (resetStateForNewFont -> resetExternalReloadState).
        const queued = fontManager.handleExternalSourceChanges([
            '/fonts/old.glyphs'
        ]);
        fontManager.resetStateForNewFont();

        expect(fontManager.externalReloadState.kind).toBe('idle');
        expect(fontManager.externalReloadState.generation).toBe(initialGen + 1);
        expect(fontManager.externalReloadState.retryTimer).toBeNull();

        await queued;
        jest.advanceTimersByTime(500);

        // Neither the queued old-generation change nor the cancelled retry timer runs.
        expect(processSpy).not.toHaveBeenCalled();
        expect(retryCallback).not.toHaveBeenCalled();
    });

    test('PreviewOverlayState clearPreviewOverlays invalidates stale async non-fused staging and tracks fused-with-staged', async () => {
        const currentFontSpy = jest
            .spyOn(fontManager, 'currentFont', 'get')
            .mockReturnValue({
                babelfontData: { upm: 1000, masters: [], glyphs: [] }
            });
        const prevInitialized = fontCompilation.isInitialized;
        fontCompilation.isInitialized = true;
        jest.spyOn(
            fontCompilation,
            'supportsFusedPreviewCompile'
        ).mockReturnValue(true);

        const sendGate = createDeferred();
        jest.spyOn(
            fontManager,
            'sendWorkerPreviewDrawingOverlay'
        ).mockImplementationOnce(() => sendGate.promise);

        try {
            const genBefore = fontManager.previewOverlayState.generation;
            const pendingStage =
                fontManager.submitDrawingUpdatesToWorkerPreview([
                    {
                        glyphName: 'a',
                        layerId: 'M1',
                        layerData: { id: 'M1', width: 500, shapes: [] }
                    }
                ]);

            // Clear overlays while async non-fused staging is still in flight.
            fontManager.clearPendingFusedPreviewOverlay();
            expect(fontManager.previewOverlayState.kind).toBe('none');
            expect(fontManager.previewOverlayState.generation).toBeGreaterThan(
                genBefore
            );

            sendGate.resolve(true);
            await pendingStage;

            // Stale async completion must not transition state out of `none`.
            expect(fontManager.previewOverlayState.kind).toBe('none');
            expect(fontManager.hasFusedPreviewOverlay).toBe(false);

            // Successful non-fused staging transitions `none` -> `staged-non-fused`.
            jest.spyOn(
                fontManager,
                'sendWorkerPreviewDrawingOverlay'
            ).mockResolvedValueOnce(true);
            await fontManager.submitDrawingUpdatesToWorkerPreview([
                {
                    glyphName: 'b',
                    layerId: 'M1',
                    layerData: { id: 'M1', width: 520, shapes: [] }
                }
            ]);
            expect(fontManager.previewOverlayState.kind).toBe(
                'staged-non-fused'
            );

            // Staging fused kerning preview replaces staged-non-fused with fused.
            expect(
                fontManager.stageLiveKerningPreview([
                    {
                        masterId: 'M1',
                        isRtl: false,
                        firstKey: 'A',
                        secondKey: 'V',
                        value: -30
                    }
                ])
            ).toBe(true);
            expect(fontManager.previewOverlayState.kind).toBe('fused');
            expect(fontManager.hasFusedPreviewOverlay).toBe(true);

            // Clearing overlays resets cleanly to `none`.
            fontManager.clearPendingFusedPreviewOverlay();
            expect(fontManager.previewOverlayState.kind).toBe('none');
            expect(fontManager.hasFusedPreviewOverlay).toBe(false);
        } finally {
            currentFontSpy.mockRestore();
            fontCompilation.isInitialized = prevInitialized;
        }
    });
});
