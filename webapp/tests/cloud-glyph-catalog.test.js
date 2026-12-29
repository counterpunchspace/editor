const {
    applyCloudOwnedData,
    buildLeanGlyphCatalog,
    catalogFromCoreJson,
    catalogNeedsUpdate,
    CLOUD_PLUGIN_OWNED_KEY,
    CORE_CODEPOINT_INDEX_KEY,
    CORE_GLYPH_CATALOG_KEY,
    ensureImmutableGlyphId,
    patchCloudOwnedGlyph,
    stripOwnedFontData,
    tombstoneCloudOwnedGlyphs
} = require('../js/filesystem-plugins/cloud-glyph-catalog');
const { hydratedShards } = require('./helpers/hydrated-shards');
const {
    buildFontDepsIndex,
    buildFontDepsForGlyph,
    computeSparseHydrationPartition,
    depsNeedUpdate,
    layoutGlyphIdsFromFeatureCode,
    closeForwardComponentIds,
    closeComponentNamesFromFontJson,
    closeReverseComponentNamesFromDeps,
    afdkoFeatureCodeFromFontJson,
    catalogEntriesForDepsParse,
    catalogNameIndexFromEntries,
    planSparseHydration,
    parseMetricsKeyReferencedNames,
    patchSourceEdges,
    readFontDepsIndex,
    seedGlyphIdsFromText,
    sparseReverseDependentIds,
    sparseWriteClosureIds,
    resolveHydrationSeeds,
    writeFontDepsYMap,
    writeCompleteFontDepsIfLoaded
} = require('../js/filesystem-plugins/cloud-font-deps');

const computeSparseHydrationSet = (options) =>
    computeSparseHydrationPartition(options).loadIds;
const glyphIdsForSparseHydration = (options) =>
    planSparseHydration({
        ...options,
        seedIds: options.seedIds || []
    }).loadIds;
const layoutSubstitutionIdsFromFeatureCode = layoutGlyphIdsFromFeatureCode;
const closeLayoutSubstitutionsFromFeatureCode = layoutGlyphIdsFromFeatureCode;
const sparseHydrationSeedsFromText = (fontJson, text) =>
    resolveHydrationSeeds({ fontJson, text });
const countYDocItems = (doc) => {
    let count = 0;
    doc.store.clients.forEach((structs) => {
        count += structs.length;
    });
    return count;
};
const readWorkingGlyphIds = (depsMap) => {
    const working = depsMap.get('working');
    if (!(working instanceof Y.Map) || working.size === 0) {
        return [];
    }
    const ids = [];
    working.forEach((value, glyphId) => {
        if (value === '1' && glyphId) {
            ids.push(glyphId);
        }
    });
    return ids;
};
const writeWorkingGlyphIds = (depsMap, glyphIds) => {
    let working = depsMap.get('working');
    if (!(working instanceof Y.Map)) {
        working = new Y.Map();
        depsMap.set('working', working);
    }
    working.clear();
    for (const id of new Set(glyphIds.filter(Boolean))) {
        working.set(id, '1');
    }
};
const { mapPool } = require('../js/filesystem-plugins/cloud-bounded-io');
const {
    classifyShardByteLength,
    evaluateShardSizes,
    MAX_SHARD_BYTES,
    WARNING_SHARD_BYTES,
    shouldAutoSparseHydrate,
    shouldExactEncodeAssetSize,
    trimPreviousWorkingIds,
    applySparseResidencyBudget,
    assertHydrateBatchBudget
} = require('../js/filesystem-plugins/cloud-shard-limits');
const {
    CloudDocumentSet,
    FONT_CORE_DOCUMENT_ID,
    GLYPH_SYNC_MAP_KEY,
    GLYPH_SYNC_REVISION_KEY,
    glyphDocumentId,
    hydrateSparseGlyphsToFixedPoint
} = require('../js/filesystem-plugins/cloud-document-set');
const Y = require('yjs');
const {
    fillGlyphYMap,
    fromYType,
    jsonToCoreFontMap,
    jsonToYDoc,
    toYType
} = require('../js/change-bridge-ydoc');
const { PatchSyncEngine } = require('../js/patch-sync-engine');
const { Font } = require('../js/babelfont-model');

const TEST_STATION_ID = 'station-regular';

function testStation() {
    return {
        id: TEST_STATION_ID,
        name: { dflt: 'Regular' },
        location: {},
        guides: [],
        metrics: {},
        kerning: {}
    };
}

function stationLink() {
    return { type: 'DefaultForMaster', master: TEST_STATION_ID };
}

describe('cloud glyph catalog', () => {
    const font = {
        upm: 1000,
        glyphs: [
            {
                name: 'A',
                codepoints: [65],
                exported: true,
                layers: [
                    {
                        shapes: [{ reference: 'B' }]
                    }
                ]
            },
            {
                name: 'B',
                codepoints: [66],
                exported: true,
                layers: []
            }
        ]
    };

    it('assigns immutable ids and builds catalog plus cmap', () => {
        const { entries, codepointIndex } = buildLeanGlyphCatalog(font);
        const catalogEntries = Object.values(entries);
        expect(catalogEntries).toHaveLength(2);
        expect(catalogEntries[0].glyphId).toBeTruthy();
        expect(catalogEntries[0].name).toBe('A');
        expect(codepointIndex['65']).toEqual([catalogEntries[0].glyphId]);
        expect(ensureImmutableGlyphId(font.glyphs[0])).toBe(
            catalogEntries[0].glyphId
        );
    });

    it('rejects duplicate immutable glyph ids instead of overwriting a shard', () => {
        expect(() =>
            buildLeanGlyphCatalog({
                glyphs: [
                    { id: 'duplicate', name: 'A', layers: [] },
                    { id: 'duplicate', name: 'B', layers: [] }
                ]
            })
        ).toThrow('Duplicate immutable glyph id: duplicate');
    });

    it('records component dependencies by glyph id', () => {
        const { entries } = buildLeanGlyphCatalog(font);
        const deps = buildFontDepsIndex(font);
        const catalogEntries = Object.values(entries);
        expect(
            deps.edges[catalogEntries[0].glyphId][catalogEntries[1].glyphId]
        ).toBe('component');
        expect(catalogEntries[0].componentIds).toEqual([
            catalogEntries[1].glyphId
        ]);
    });

    it('strips plugin-owned catalog data', () => {
        applyCloudOwnedData(font);
        expect(font[CORE_GLYPH_CATALOG_KEY]).toBeTruthy();
        expect(font.format_specific?.[CLOUD_PLUGIN_OWNED_KEY]).toBeUndefined();
        const stripped = stripOwnedFontData(font);
        expect(stripped[CORE_GLYPH_CATALOG_KEY]).toBeUndefined();
        expect(stripped[CORE_CODEPOINT_INDEX_KEY]).toBeUndefined();
        expect(
            stripped.format_specific?.[CLOUD_PLUGIN_OWNED_KEY]
        ).toBeUndefined();
        expect(font[CORE_GLYPH_CATALOG_KEY]).toBeTruthy();
    });

    it('keeps live glyph ids and strips them only on export copies', () => {
        applyCloudOwnedData(font);
        expect(typeof font.glyphs[0].id).toBe('string');
        const stripped = stripOwnedFontData(font);
        expect(stripped.glyphs[0].id).toBeUndefined();
        expect(font.glyphs[0].id).toBeTruthy();
    });

    it('keeps unloaded catalog rows and componentIds on a sparse rebuild', () => {
        const fontJson = {
            glyphs: [
                {
                    id: 'a-id',
                    name: 'a',
                    codepoints: [97],
                    layers: []
                },
                {
                    id: 'adi-id',
                    name: 'adieresis',
                    codepoints: [228],
                    layers: [{ shapes: [{ reference: 'a' }] }]
                }
            ]
        };
        applyCloudOwnedData(fontJson);
        expect(fontJson[CORE_GLYPH_CATALOG_KEY]['adi-id'].componentIds).toEqual(
            ['a-id']
        );
        const sparse = {
            ...fontJson,
            glyphs: [fontJson.glyphs[0]]
        };
        sparse[CORE_GLYPH_CATALOG_KEY] = fontJson[CORE_GLYPH_CATALOG_KEY];
        sparse[CORE_CODEPOINT_INDEX_KEY] = fontJson[CORE_CODEPOINT_INDEX_KEY];
        const owned = applyCloudOwnedData(sparse);
        expect(owned.glyphCatalog['adi-id'].deleted).not.toBe(true);
        expect(owned.glyphCatalog['adi-id'].componentIds).toEqual(['a-id']);
        expect(owned.glyphCatalog['adi-id'].name).toBe('adieresis');
    });

    it('does not embed fontDeps in the core-owned catalog blob', () => {
        const owned = applyCloudOwnedData({
            glyphs: [{ name: 'A', layers: [] }]
        });
        expect(owned.fontDeps).toBeUndefined();
        expect(Object.keys(owned.glyphCatalog)).toHaveLength(1);
    });

    it('stores catalog and cmap as core-root maps, not format_specific', () => {
        const fontJson = {
            glyphs: [{ name: 'A', codepoints: [65], layers: [] }]
        };
        applyCloudOwnedData(fontJson);
        expect(fontJson[CORE_GLYPH_CATALOG_KEY]).toBeTruthy();
        expect(fontJson[CORE_CODEPOINT_INDEX_KEY]['65']).toHaveLength(1);
        expect(
            fontJson.format_specific?.[CLOUD_PLUGIN_OWNED_KEY]
        ).toBeUndefined();
        const set = new CloudDocumentSet();
        set.initFromFontJson(fontJson);
        const catalogMap = set.coreDoc
            .getMap('font')
            .get(CORE_GLYPH_CATALOG_KEY);
        const cmapMap = set.coreDoc
            .getMap('font')
            .get(CORE_CODEPOINT_INDEX_KEY);
        expect(catalogMap).toBeInstanceOf(Y.Map);
        expect(cmapMap).toBeInstanceOf(Y.Map);
        expect(
            set.coreDoc.getMap('font').get('format_specific')
        ).toBeUndefined();
        set.destroy();
    });

    it('does not read a nested format_specific catalog', () => {
        const doc = new Y.Doc();
        const fontMap = doc.getMap('font');
        jsonToCoreFontMap(
            {
                upm: 1000,
                format_specific: {
                    [CLOUD_PLUGIN_OWNED_KEY]: {
                        fontDeps: { stale: true },
                        glyphCatalog: {
                            'id-a': { glyphId: 'id-a', name: 'a' }
                        },
                        codepointIndex: { 97: ['id-a'] }
                    }
                }
            },
            fontMap
        );
        expect(fontMap.get(CORE_GLYPH_CATALOG_KEY)).toBeUndefined();
        expect(fontMap.get(CORE_CODEPOINT_INDEX_KEY)).toBeUndefined();
        expect(fontMap.get('format_specific')).toBeUndefined();
        doc.destroy();
    });

    it('patches one catalog entry and its cmap memberships', () => {
        applyCloudOwnedData(font);
        const aId = font.glyphs[0].id;
        font.glyphs[0].codepoints = [67];
        const owned = patchCloudOwnedGlyph(font, 'A');
        expect(owned.glyphCatalog[aId].codepoints).toEqual([67]);
        expect(owned.codepointIndex['65']).toBeUndefined();
        expect(owned.codepointIndex['67']).toEqual([aId]);
    });

    it('patches an added glyph by its id when a deleted one keeps the name', () => {
        applyCloudOwnedData(font);
        const staleId = font.glyphs[0].id;
        // The body still lists the glyph deleted elsewhere, and the new one.
        font.glyphs.push({ ...font.glyphs[0], id: 'id-added', codepoints: [] });
        const owned = patchCloudOwnedGlyph(font, 'A', 'id-added');
        expect(owned.glyphCatalog['id-added']).toEqual(
            expect.objectContaining({ glyphId: 'id-added', name: 'A' })
        );
        expect(owned.glyphCatalog[staleId]).toBeDefined();
    });

    it('uses the fallback added glyph record instead of falling back to a stale glyph by name', () => {
        applyCloudOwnedData(font);
        const staleId = font.glyphs[0].id;
        // Simulate a racing catch-up clobbering the body back to the old id
        // before deferred catalog projection runs.
        const fallback = {
            id: 'id-readded',
            name: 'A',
            codepoints: [],
            exported: true,
            layers: []
        };
        const owned = patchCloudOwnedGlyph(font, 'A', 'id-readded', fallback);
        expect(owned.glyphCatalog['id-readded']).toEqual(
            expect.objectContaining({
                glyphId: 'id-readded',
                name: 'A',
                deleted: false
            })
        );
        expect(owned.glyphCatalog[staleId]).toBeDefined();
    });

    it('ignores outline and format-specific edits for catalog rebuilds', () => {
        expect(
            catalogNeedsUpdate([
                'glyphs',
                'A',
                'layers',
                'layer-1',
                'shapes',
                0,
                'nodes',
                0,
                'x'
            ])
        ).toBe(false);
        expect(
            catalogNeedsUpdate(['glyphs', 'A', 'format_specific', 'plugin'])
        ).toBe(false);
        expect(catalogNeedsUpdate(['glyphs', 'A', 'codepoints'])).toBe(true);
        expect(
            catalogNeedsUpdate([
                'glyphs',
                'A',
                'layers',
                'layer-1',
                'shapes',
                0,
                'reference'
            ])
        ).toBe(true);
        expect(
            catalogNeedsUpdate([
                'glyphs',
                'adieresis',
                'layers',
                'layer-1',
                'shapes',
                0
            ])
        ).toBe(true);
        expect(catalogNeedsUpdate(['glyphs', 'A'])).toBe(true);
    });
});

describe('font-deps UUID edges', () => {
    it('rebuilds dependencies only for reference and metrics-key leaves', () => {
        expect(
            depsNeedUpdate([
                'glyphs',
                'A',
                'layers',
                'layer-1',
                'shapes',
                0,
                'reference'
            ])
        ).toBe(true);
        expect(depsNeedUpdate(['glyphs', 'A', 'leftMetricsKey'])).toBe(true);
        expect(depsNeedUpdate(['glyphs', 'A', 'rightMetricsKey'])).toBe(true);
        expect(depsNeedUpdate(['glyphs', 'A', 'widthMetricsKey'])).toBe(true);
        expect(
            depsNeedUpdate(['glyphs', 'A', 'format_specific', 'metric_left'])
        ).toBe(true);
        expect(
            depsNeedUpdate([
                'glyphs',
                'adieresis',
                'layers',
                'layer-1',
                'shapes',
                0
            ])
        ).toBe(true);
        expect(
            depsNeedUpdate([
                'glyphs',
                'A',
                'layers',
                'layer-1',
                'shapes',
                0,
                'nodes',
                0,
                'x'
            ])
        ).toBe(false);
        expect(
            depsNeedUpdate([
                'glyphs',
                'A',
                'layers',
                'layer-1',
                'geometryTopology'
            ])
        ).toBe(false);
    });
});

describe('live font-deps updates', () => {
    const {
        CloudPlugin
    } = require('../js/filesystem-plugins/plugins/cloud-plugin');
    const previousFontManager = window.fontManager;
    const previousPatchSync = window.patchSyncEngine;
    const previousCloudPlugin = window.cloudPlugin;

    afterEach(() => {
        window.fontManager = previousFontManager;
        window.patchSyncEngine = previousPatchSync;
        window.cloudPlugin = previousCloudPlugin;
    });

    function liveDrawing(shapes = []) {
        return { id: 'layer-1', width: 600, master: stationLink(), shapes };
    }

    function liveComponent(reference) {
        return {
            reference,
            transform: {
                translation: [0, 0],
                rotation: 0,
                scale: [1, 1],
                skew: [0, 0],
                order: 'RestOfTheWorld'
            }
        };
    }

    function startLiveSession(fontJson) {
        fontJson.masters = [testStation()];
        applyCloudOwnedData(fontJson);
        const bridge = new PatchSyncEngine('live-deps');
        bridge.initFromJson(fontJson);
        const owned = catalogFromCoreJson(fontJson);
        bridge.syncCloudOwnedProjection(owned);
        bridge.syncFontDepsFromFontJson(fontJson);
        const plugin = new CloudPlugin();
        plugin._refreshAssetLimitsAfterCatalogChange = async () => {};
        plugin._recomputeActiveAssetSize = () => {};
        window.patchSyncEngine = bridge;
        window.fontManager = {
            currentFont: {
                sourcePlugin: plugin,
                path: 'cloud://live-deps-asset',
                isCloudBacked: () => true,
                babelfontData: bridge.getFontJsonSnapshot()
            }
        };
        plugin._startTrackingActiveAssetSize('live-deps-asset', bridge);
        plugin.canMutateCurrentAsset = () => true;
        return { bridge, plugin, fontJson: bridge.getFontJsonSnapshot() };
    }

    it('an unavailable cloud WAL makes the font read-only and refuses glyph syncs', async () => {
        const { bridge, plugin } = startLiveSession({
            upm: 1000,
            glyphs: [{ name: 'a', layers: [liveDrawing()] }]
        });
        // Use the real check instead of the session helper's stub.
        delete plugin.canMutateCurrentAsset;
        plugin._activeAssetId = 'live-deps-asset';
        plugin._liveSession = {
            walHealth: 'unavailable',
            getAccessSnapshot: () => ({})
        };
        window.cloudPlugin = plugin;

        expect(plugin.canMutateCurrentAsset()).toBe(false);
        expect(() =>
            bridge.syncGlyphFromJson(
                'a',
                'blocked wal',
                undefined,
                undefined,
                'layer-1',
                undefined,
                undefined,
                undefined,
                'test-sync',
                null
            )
        ).toThrow(/read-only/);

        plugin._liveSession.walHealth = 'ready';
        expect(plugin.canMutateCurrentAsset()).toBe(true);
    });

    it('writes font-deps once for a linked window commit across several glyphs', () => {
        const { setYPath } = require('../js/change-bridge-ydoc');
        const {
            bridge: main,
            plugin,
            fontJson: live
        } = startLiveSession({
            upm: 1000,
            glyphs: ['a', 'b', 'c'].map((name) => ({
                name,
                layers: [liveDrawing()]
            }))
        });
        // A linked window starts from main's own state, so every packet it
        // relays builds on items main already has.
        const linked = new PatchSyncEngine('linked');
        linked.applyDocumentSetState(main.encodeDocumentSet());
        const relayed = [];
        linked.onLocalUpdate((update, message, _entries, documentId) => {
            relayed.push({ update, message, documentId });
        });
        // One width edit in the linked window that reaches three glyphs, as
        // metrics keys do: one packet per glyph room.
        const shards = linked.encodeDocumentSet();
        const operations = [];
        const documentUpdates = [];
        for (const glyph of live.glyphs) {
            const drawing = glyph.layers[0];
            const documentId = linked.documentIdForPath(['glyphs', glyph.name]);
            const doc = new Y.Doc({ gc: false });
            Y.applyUpdate(
                doc,
                shards.find((shard) => shard.documentId === documentId).bytes
            );
            const baseline = Y.encodeStateVector(doc);
            const newDrawing = { ...drawing, width: 590 };
            doc.transact(() => {
                setYPath(
                    doc.getMap('glyph'),
                    ['layers', drawing.id],
                    newDrawing
                );
            });
            documentUpdates.push({
                documentId,
                update: Y.encodeStateAsUpdate(doc, baseline)
            });
            operations.push({
                op: 'set',
                path: ['glyphs', glyph.name, 'layers', drawing.id],
                oldValue: drawing,
                newValue: newDrawing,
                applyMode: 'drawing-snapshot',
                workerReplayTargets: [
                    { glyphName: glyph.name, layerId: drawing.id }
                ]
            });
        }
        linked.applyLocalGeneratedYjsUpdate(
            documentUpdates[0].update,
            operations,
            'Set width',
            null,
            documentUpdates
        );
        expect(relayed.map((packet) => packet.documentId)).toEqual(
            documentUpdates.map((packet) => packet.documentId)
        );

        const sent = [];
        main.onLocalUpdate((_update, _message, _entries, documentId) => {
            sent.push(documentId);
        });
        // Main applies the relayed commit in one batch, as WindowSync does.
        main.runWithBatchedRemoteAfterSync(() => {
            for (const packet of relayed) {
                main.applyRemoteUpdate(
                    packet.update,
                    undefined,
                    [packet.message],
                    packet.documentId,
                    { fromLinkedWindow: true }
                );
            }
        });

        expect(sent.filter((id) => id === 'font-deps')).toHaveLength(1);
        // That one write covers every glyph of the commit.
        const deps = readFontDepsIndex(main.depsDoc.getMap('deps'));
        for (const packet of relayed) {
            expect(deps.sourceRevision).toHaveProperty(
                packet.documentId.slice('glyph:'.length)
            );
        }
        plugin._stopTrackingActiveAssetSize();
        main.destroy();
        linked.destroy();
    });

    it('sends a font-deps write with collaboration metadata that a peer applies', () => {
        const fontJson = {
            upm: 1000,
            glyphs: [
                { name: 'a', layers: [liveDrawing()] },
                { name: 'n', layers: [liveDrawing()] },
                {
                    name: 'adieresis',
                    layers: [liveDrawing([liveComponent('n')])]
                }
            ]
        };
        const { bridge, plugin, fontJson: live } = startLiveSession(fontJson);
        const peer = new PatchSyncEngine('peer');
        peer.initFromJson(JSON.parse(JSON.stringify(live)));
        Y.applyUpdate(peer.depsDoc, Y.encodeStateAsUpdate(bridge.depsDoc));
        const sent = [];
        bridge.onLocalUpdate((update, message, _entries, documentId) => {
            sent.push({ update, message, documentId });
        });
        live.glyphs.find(
            (glyph) => glyph.name === 'adieresis'
        ).layers[0].shapes[0].reference = 'a';
        bridge.recordChange(
            ['glyphs', 'adieresis', 'layers', 'layer-1', 'shapes', 0],
            'reference',
            'n',
            'a'
        );

        const deps = sent.filter((packet) => packet.documentId === 'font-deps');
        expect(deps).toHaveLength(1);
        expect(deps[0].message?.changes?.length).toBeGreaterThan(0);
        expect(() =>
            peer.applyRemoteUpdate(
                deps[0].update,
                undefined,
                [deps[0].message],
                'font-deps',
                { captureInUndo: false }
            )
        ).not.toThrow();
        const aId = live.glyphs.find((glyph) => glyph.name === 'a').id;
        const adiId = live.glyphs.find(
            (glyph) => glyph.name === 'adieresis'
        ).id;
        expect(
            readFontDepsIndex(peer.depsDoc.getMap('deps')).edges[adiId][aId]
        ).toBe('component');
        expect(
            peer.getFontJsonSnapshot().glyphs.map((glyph) => glyph.name)
        ).toEqual(['a', 'n', 'adieresis']);
        plugin._stopTrackingActiveAssetSize();
        bridge.destroy();
        peer.destroy();
    });

    it('a catch-up that lands after a glyph was deleted does not bring it back', () => {
        const {
            bridge: owner,
            plugin,
            fontJson: live
        } = startLiveSession({
            upm: 1000,
            glyphs: [
                { name: 'a', layers: [liveDrawing()] },
                { name: 'x', layers: [liveDrawing()] }
            ]
        });
        const xId = live.glyphs.find((glyph) => glyph.name === 'x').id;
        const xState = owner.encodeDocumentState(`glyph:${xId}`);
        const peerJson = JSON.parse(JSON.stringify(live));
        tombstoneCloudOwnedGlyphs(peerJson, [xId]);
        peerJson.glyphs = peerJson.glyphs.filter((glyph) => glyph.name !== 'x');
        const peer = new PatchSyncEngine('peer');
        peer.initFromJson(peerJson);
        peer.syncCloudOwnedProjection(catalogFromCoreJson(peerJson));

        expect(peer.applyDocumentCatchUp(`glyph:${xId}`, xState)).toBe(false);
        expect(
            peer.getFontJsonSnapshot().glyphs.map((glyph) => glyph.name)
        ).toEqual(['a']);
        expect(peer.hasResidentGlyphDocument(`glyph:${xId}`)).toBe(false);
        plugin._stopTrackingActiveAssetSize();
        owner.destroy();
        peer.destroy();
    });

    it('patches component edges and reverse-close when a reference is committed', () => {
        const fontJson = {
            upm: 1000,
            glyphs: [
                {
                    name: 'a',
                    layers: [liveDrawing()]
                },
                {
                    name: 'n',
                    layers: [liveDrawing()]
                },
                {
                    name: 'adieresis',
                    layers: [liveDrawing([liveComponent('n')])]
                }
            ]
        };
        const { bridge, plugin, fontJson: live } = startLiveSession(fontJson);
        const aId = live.glyphs.find((glyph) => glyph.name === 'a').id;
        const nId = live.glyphs.find((glyph) => glyph.name === 'n').id;
        const adiId = live.glyphs.find(
            (glyph) => glyph.name === 'adieresis'
        ).id;
        expect(
            readFontDepsIndex(bridge.depsDoc.getMap('deps')).edges[adiId][nId]
        ).toBe('component');
        expect(
            computeSparseHydrationPartition({
                seedIds: [aId],
                edges: readFontDepsIndex(bridge.depsDoc.getMap('deps')).edges,
                catalog: catalogEntriesForDepsParse(live)
            }).workingIds
        ).toEqual([aId]);

        live.glyphs.find(
            (glyph) => glyph.name === 'adieresis'
        ).layers[0].shapes[0].reference = 'a';
        bridge.recordChange(
            ['glyphs', 'adieresis', 'layers', 'layer-1', 'shapes', 0],
            'reference',
            'n',
            'a'
        );

        const edges = readFontDepsIndex(bridge.depsDoc.getMap('deps')).edges;
        expect(edges[adiId][aId]).toBe('component');
        expect(edges[adiId][nId]).toBeUndefined();
        expect(
            catalogFromCoreJson(live).glyphCatalog[adiId].componentIds
        ).toEqual([aId]);
        expect(
            computeSparseHydrationPartition({
                seedIds: [aId],
                edges,
                catalog: catalogEntriesForDepsParse(live)
            }).workingIds.sort()
        ).toEqual([aId, adiId].sort());
        plugin._stopTrackingActiveAssetSize();
        bridge.destroy();
    });

    it('patches metrics-key edges into hidden hydration when a metrics key is committed', () => {
        const fontJson = {
            upm: 1000,
            glyphs: [
                {
                    name: 'a',
                    layers: [liveDrawing()]
                },
                {
                    name: 'n',
                    layers: [liveDrawing()]
                }
            ]
        };
        const { bridge, plugin, fontJson: live } = startLiveSession(fontJson);
        const aId = live.glyphs[0].id;
        const nId = live.glyphs[1].id;
        live.glyphs[0].leftMetricsKey = 'n';
        bridge.recordChange(['glyphs', 'a'], 'leftMetricsKey', undefined, 'n');

        const edges = readFontDepsIndex(bridge.depsDoc.getMap('deps')).edges;
        expect(edges[aId][nId]).toBe('metrics-key');
        const partition = computeSparseHydrationPartition({
            seedIds: [aId],
            edges,
            catalog: catalogEntriesForDepsParse(live)
        });
        expect(partition.workingIds).toEqual([aId]);
        expect(partition.hiddenIds.sort()).toEqual([nId].sort());
        plugin._stopTrackingActiveAssetSize();
        bridge.destroy();
    });

    it('keeps the whole metrics write closure of a working glyph resident', () => {
        const fontJson = {
            upm: 1000,
            glyphs: [
                { name: 'a', layers: [liveDrawing()] },
                {
                    name: 'a.wide',
                    leftMetricsKey: '=a',
                    layers: [liveDrawing()]
                },
                { name: 'a.wide.sc', layers: [liveDrawing()] },
                {
                    name: 'adieresis.wide',
                    layers: [liveDrawing([liveComponent('a.wide')])]
                },
                { name: 'h', leftMetricsKey: '=n', layers: [liveDrawing()] },
                { name: 'n', layers: [liveDrawing()] }
            ]
        };
        const { bridge, plugin, fontJson: live } = startLiveSession(fontJson);
        const id = (name) => live.glyphs.find((g) => g.name === name).id;
        live.glyphs.find((g) => g.name === 'a.wide.sc').leftMetricsKey =
            '=a.wide';
        bridge.recordChange(
            ['glyphs', 'a.wide.sc'],
            'leftMetricsKey',
            undefined,
            '=a.wide'
        );
        live.glyphs.find((g) => g.name === 'a').rightMetricsKey = '=n';
        bridge.recordChange(
            ['glyphs', 'a'],
            'rightMetricsKey',
            undefined,
            '=n'
        );

        const edges = readFontDepsIndex(bridge.depsDoc.getMap('deps')).edges;
        expect(edges[id('a.wide.sc')][id('a.wide')]).toBe('metrics-key');
        const partition = computeSparseHydrationPartition({
            seedIds: [id('a')],
            edges,
            catalog: catalogEntriesForDepsParse(live)
        });
        expect(partition.workingIds).toEqual([id('a')]);
        // Editing `a` rewrites a.wide, then a.wide.sc and the automatic
        // composite adieresis.wide. `n` is a stem: never reverse from it.
        expect(partition.hiddenIds.sort()).toEqual(
            [
                id('a.wide'),
                id('a.wide.sc'),
                id('adieresis.wide'),
                id('n')
            ].sort()
        );
        expect(partition.loadIds).not.toContain(id('h'));
        plugin._stopTrackingActiveAssetSize();
        bridge.destroy();
    });

    it('refuses an edit whose write closure is not resident in a sparse session', async () => {
        const fontJson = {
            upm: 1000,
            glyphs: [
                { name: 'a', layers: [liveDrawing()] },
                { name: 'acutecomb', layers: [liveDrawing()] },
                {
                    name: 'aacute',
                    layers: [
                        liveDrawing([
                            liveComponent('a'),
                            liveComponent('acutecomb')
                        ])
                    ]
                },
                {
                    name: 'eacute',
                    layers: [liveDrawing([liveComponent('acutecomb')])]
                },
                { name: 'z', layers: [liveDrawing()] }
            ]
        };
        const { bridge, plugin, fontJson: live } = startLiveSession(fontJson);
        const ids = new Map(live.glyphs.map((g) => [g.name, g.id]));
        const id = (name) => ids.get(name);
        const partition = computeSparseHydrationPartition({
            seedIds: [id('a')],
            edges: readFontDepsIndex(bridge.depsDoc.getMap('deps')).edges,
            catalog: catalogEntriesForDepsParse(live)
        });
        // The nested mark is working (editable) but its other composite is not
        // loaded by the plan.
        expect(partition.workingIds).toContain(id('acutecomb'));
        expect(partition.loadIds).not.toContain(id('eacute'));
        bridge.beginSparseWorkingSet(partition.workingIds);
        bridge.unloadCleanGlyphDocuments(partition.loadIds, {
            ignorePeers: true
        });
        expect(bridge.hasResidentGlyphDocument(`glyph:${id('eacute')}`)).toBe(
            false
        );

        expect(bridge.listSparseWriteBlockers(['a'])).toEqual([]);
        expect(bridge.listSparseWriteBlockers(['acutecomb'])).toEqual([
            'eacute'
        ]);
        expect(() =>
            bridge.recordChange(
                ['glyphs', 'acutecomb', 'layers', 'layer-1'],
                'width',
                600,
                620
            )
        ).toThrow(/still on the server \(eacute\)/);
        expect(bridge.listNonResidentMetricsKeyReferences('=z+10')).toEqual([
            'z'
        ]);
        expect(bridge.listNonResidentMetricsKeyReferences('=a')).toEqual([]);
        // A key naming a glyph that stays on the server is refused, not stored.
        const requested = [];
        plugin.ensureSparseHydration = async (input) => {
            requested.push(input.glyphNames);
            return [];
        };
        await expect(plugin.prepareMetricsKeyInput('=z+10')).resolves.toBe(
            false
        );
        expect(requested).toEqual([['z']]);
        await expect(plugin.prepareMetricsKeyInput('=a')).resolves.toBe(true);
        plugin._stopTrackingActiveAssetSize();
        bridge.destroy();
    });

    it('rebuilds font-deps from loaded glyphs with the same index as seed', () => {
        const previousAlert = window.alert;
        const alerts = [];
        window.alert = (message) => {
            alerts.push(String(message));
        };
        const fontJson = {
            upm: 1000,
            glyphs: [
                {
                    name: 'a',
                    rightMetricsKey: 'n',
                    layers: [liveDrawing()]
                },
                {
                    name: 'n',
                    layers: [liveDrawing()]
                },
                {
                    name: 'adieresis',
                    layers: [liveDrawing([liveComponent('a')])]
                }
            ]
        };
        const { bridge, plugin, fontJson: live } = startLiveSession(fontJson);
        const expected = buildFontDepsIndex(live);
        bridge.depsDoc.transact(() => {
            writeFontDepsYMap(bridge.depsDoc.getMap('deps'), {
                edges: {},
                sourceRevision: {}
            });
        });
        expect(readFontDepsIndex(bridge.depsDoc.getMap('deps')).edges).toEqual(
            {}
        );
        expect(plugin.rebuildFontDepsFromLoadedGlyphs()).toBe(true);
        expect(readFontDepsIndex(bridge.depsDoc.getMap('deps')).edges).toEqual(
            expected.edges
        );
        expect(alerts.join(' ')).toMatch(
            /Rebuilt font-deps from loaded glyphs/
        );

        window.fontManager.currentFont.babelfontData = {
            ...live,
            glyphs: [live.glyphs[0]]
        };
        expect(plugin.rebuildFontDepsFromLoadedGlyphs()).toBe(false);
        expect(alerts.join(' ')).toMatch(/every catalog glyph is loaded/);
        window.alert = previousAlert;
        plugin._stopTrackingActiveAssetSize();
        bridge.destroy();
    });

    it('patches component edges when a whole component shape is added', () => {
        const fontJson = {
            upm: 1000,
            glyphs: [
                {
                    name: 'a',
                    layers: [liveDrawing()]
                },
                {
                    name: 'adieresis',
                    layers: [liveDrawing()]
                }
            ]
        };
        const { bridge, plugin, fontJson: live } = startLiveSession(fontJson);
        const aId = live.glyphs[0].id;
        const adiId = live.glyphs[1].id;
        const shape = liveComponent('a');
        live.glyphs[1].layers[0].shapes.push(shape);
        bridge.recordAdd(
            ['glyphs', 'adieresis', 'layers', 'layer-1', 'shapes', 0],
            shape
        );

        const edges = readFontDepsIndex(bridge.depsDoc.getMap('deps')).edges;
        expect(edges[adiId][aId]).toBe('component');
        expect(
            computeSparseHydrationPartition({
                seedIds: [aId],
                edges,
                catalog: catalogEntriesForDepsParse(live)
            }).workingIds.sort()
        ).toEqual([aId, adiId].sort());
        plugin._stopTrackingActiveAssetSize();
        bridge.destroy();
    });
});

describe('font-deps UUID edges continued', () => {
    it('repairs a loaded source using only the lean catalog', () => {
        const glyph = {
            id: 'source',
            leftMetricsKey: '=base',
            layers: [{ shapes: [{ reference: 'acute' }] }]
        };
        expect(
            buildFontDepsForGlyph(glyph, [
                { glyphId: 'source', name: 'source' },
                { glyphId: 'base-id', name: 'base' },
                { glyphId: 'acute-id', name: 'acute' }
            ])
        ).toEqual({
            'base-id': 'metrics-key',
            'acute-id': 'component'
        });
    });

    it('projection-lag repair expands sparse hydration to a fixed point', () => {
        const Y = require('yjs');
        const depsDoc = new Y.Doc();
        const depsMap = depsDoc.getMap('deps');
        const catalog = [
            { glyphId: 'a-id', name: 'a' },
            { glyphId: 'acute-id', name: 'acute' }
        ];
        // The stale projection has no a → acute edge, so the first closure
        // can only request its seed.
        patchSourceEdges(depsMap, 'a-id', {}, 'stale-revision');
        const firstPass = computeSparseHydrationSet({
            seedIds: ['a-id'],
            edges: readFontDepsIndex(depsMap).edges
        });
        expect(firstPass).toEqual(['a-id']);

        // Once that glyph shard is hydrated, its authoritative revision and
        // body repair the source map. A second closure necessarily requests
        // the previously omitted prerequisite.
        patchSourceEdges(
            depsMap,
            'a-id',
            buildFontDepsForGlyph(
                {
                    id: 'a-id',
                    layers: [{ shapes: [{ reference: 'acute' }] }]
                },
                catalog
            ),
            'authoritative-revision'
        );
        const secondPass = computeSparseHydrationSet({
            seedIds: ['a-id'],
            edges: readFontDepsIndex(depsMap).edges
        });
        expect(secondPass).toEqual(
            expect.arrayContaining(['a-id', 'acute-id'])
        );
        expect(readFontDepsIndex(depsMap).sourceRevision['a-id']).toBe(
            'authoritative-revision'
        );
    });

    it('parses metrics-key grammar instead of substring scanning', () => {
        expect(parseMetricsKeyReferencedNames('=H', ['H', 'H.ss01'])).toEqual([
            'H'
        ]);
        expect(parseMetricsKeyReferencedNames('=|H+10', ['H'])).toEqual(['H']);
        expect(parseMetricsKeyReferencedNames('=120', ['H'])).toEqual([]);
        expect(parseMetricsKeyReferencedNames('n', ['n', 'l', 'a'])).toEqual([
            'n'
        ]);
    });

    it('records a bare metrics-key name as an upstream edge', () => {
        expect(
            buildFontDepsForGlyph(
                { id: 'a-id', name: 'a', rightMetricsKey: 'n' },
                [
                    { glyphId: 'a-id', name: 'a' },
                    { glyphId: 'n-id', name: 'n' }
                ]
            )
        ).toEqual({ 'n-id': 'metrics-key' });
    });

    it('records Glyphs format_specific metric keys as upstream edges', () => {
        expect(
            buildFontDepsForGlyph(
                {
                    id: 'a-id',
                    name: 'a',
                    format_specific: { metric_right: 'n' }
                },
                [
                    { glyphId: 'a-id', name: 'a' },
                    { glyphId: 'n-id', name: 'n' }
                ]
            )
        ).toEqual({ 'n-id': 'metrics-key' });
    });

    it('splits working reverse-dependents and recursive components from hidden metrics sources', () => {
        const a = 'id-a';
        const n = 'id-n';
        const l = 'id-l';
        const e = 'id-e';
        const h = 'id-h';
        const aWide = 'id-a-wide';
        const ss03Wide = 'id-a-ss03-wide';
        const adieresis = 'id-adieresis';
        const dieresis = 'id-dieresiscomb';
        const ntilde = 'id-ntilde';
        const tilde = 'id-tildecomb';
        const lslash = 'id-lslash';
        const ae = 'id-ae';
        const layout = 'id-a-ss03';
        const edges = {
            [a]: { [n]: 'metrics-key' },
            [n]: { [l]: 'metrics-key' },
            [h]: { [n]: 'metrics-key' },
            [aWide]: { [a]: 'metrics-key' },
            [ss03Wide]: { [layout]: 'metrics-key' },
            [adieresis]: { [a]: 'component', [dieresis]: 'component' },
            [ntilde]: { [n]: 'component', [tilde]: 'component' },
            [lslash]: { [l]: 'component' },
            [ae]: { [a]: 'component', [e]: 'component' }
        };
        const partition = computeSparseHydrationPartition({
            seedIds: [a],
            layoutIds: [layout],
            edges
        });
        expect(partition.workingIds.sort()).toEqual(
            [a, layout, adieresis, ae, dieresis, e].sort()
        );
        expect(partition.hiddenIds.sort()).toEqual(
            [n, l, aWide, ss03Wide].sort()
        );
        expect(partition.loadIds).not.toEqual(
            expect.arrayContaining([h, ntilde, tilde, lslash])
        );
        const hydrate = computeSparseHydrationSet({
            seedIds: [a],
            layoutIds: [layout],
            edges
        });
        expect(hydrate.sort()).toEqual(partition.loadIds.sort());
        expect(hydrate).toHaveLength(10);
    });

    it('promotes a composite seed to its encoded base and hydrates all a-dependents', () => {
        const a = 'id-a';
        const n = 'id-n';
        const e = 'id-e';
        const adieresis = 'id-adieresis';
        const agrave = 'id-agrave';
        const aacute = 'id-aacute';
        const ae = 'id-ae';
        const aWidth = 'id-a-width';
        const dieresis = 'id-dieresiscomb';
        const grave = 'id-gravecomb';
        const acute = 'id-acutecomb';
        const ntilde = 'id-ntilde';
        const tilde = 'id-tildecomb';
        const catalog = [
            { glyphId: a, name: 'a' },
            { glyphId: n, name: 'n' },
            { glyphId: e, name: 'e' },
            { glyphId: adieresis, name: 'adieresis' },
            { glyphId: agrave, name: 'agrave' },
            { glyphId: aacute, name: 'aacute' },
            { glyphId: ae, name: 'ae' },
            { glyphId: aWidth, name: 'a.wide' },
            { glyphId: dieresis, name: 'dieresiscomb' },
            { glyphId: grave, name: 'gravecomb' },
            { glyphId: acute, name: 'acutecomb' },
            { glyphId: ntilde, name: 'ntilde' },
            { glyphId: tilde, name: 'tildecomb' }
        ];
        const edges = {
            [adieresis]: { [a]: 'component', [dieresis]: 'component' },
            [agrave]: { [a]: 'component', [grave]: 'component' },
            [aacute]: { [a]: 'component', [acute]: 'component' },
            [ae]: { [a]: 'component', [e]: 'component' },
            [aWidth]: { [a]: 'metrics-key' },
            [ntilde]: { [n]: 'component', [tilde]: 'component' }
        };
        const fromA = computeSparseHydrationPartition({
            seedIds: [a],
            edges,
            catalog
        });
        const fromAdieresis = computeSparseHydrationPartition({
            seedIds: [adieresis],
            edges,
            catalog
        });
        const expectedWorking = [
            a,
            adieresis,
            agrave,
            aacute,
            ae,
            dieresis,
            grave,
            acute,
            e
        ];
        expect(fromA.workingIds.sort()).toEqual(expectedWorking.sort());
        expect(fromAdieresis.workingIds.sort()).toEqual(expectedWorking.sort());
        expect(fromAdieresis.workingIds).toContain(a);
        expect(fromAdieresis.workingIds).toEqual(
            expect.arrayContaining([dieresis, grave, acute, e])
        );
        expect(fromAdieresis.workingIds).not.toContain(aWidth);
        expect(fromA.hiddenIds).toContain(aWidth);
        expect(fromAdieresis.hiddenIds).toContain(aWidth);
        expect(fromAdieresis.loadIds).not.toEqual(
            expect.arrayContaining([ntilde, tilde, n])
        );
        expect(
            closeReverseComponentNamesFromDeps({
                edges,
                seedNames: ['adieresis'],
                catalog
            }).sort()
        ).toEqual(['a', 'aacute', 'ae', 'agrave'].sort());
    });

    it('does not infer hydration from glyph names', () => {
        const catalog = [
            { glyphId: 'id-a', name: 'a' },
            { glyphId: 'id-e', name: 'e' },
            { glyphId: 'id-adieresis', name: 'adieresis' },
            { glyphId: 'id-ae', name: 'ae' },
            { glyphId: 'id-ae-ar', name: 'ae-ar' },
            { glyphId: 'id-a-ss03', name: 'a.ss03' },
            { glyphId: 'id-adieresis-ss03', name: 'adieresis.ss03' }
        ];
        expect(
            computeSparseHydrationPartition({
                seedIds: ['id-a'],
                layoutIds: ['id-a-ss03'],
                edges: {},
                catalog
            }).workingIds.sort()
        ).toEqual(['id-a', 'id-a-ss03'].sort());
        expect(
            closeReverseComponentNamesFromDeps({
                edges: {},
                seedNames: ['a'],
                catalog
            })
        ).toEqual([]);
    });

    it('reverse-closes stylistic composites of FEA alts from catalog componentIds', () => {
        const catalog = [
            { glyphId: 'id-a', name: 'a' },
            { glyphId: 'id-e', name: 'e' },
            {
                glyphId: 'id-adieresis',
                name: 'adieresis',
                componentIds: ['id-a', 'id-dieresiscomb']
            },
            {
                glyphId: 'id-aacute',
                name: 'aacute',
                componentIds: ['id-a', 'id-acutecomb']
            },
            {
                glyphId: 'id-ae',
                name: 'ae',
                componentIds: ['id-a', 'id-e']
            },
            { glyphId: 'id-a-ss03', name: 'a.ss03' },
            { glyphId: 'id-a-ss04', name: 'a.ss04' },
            { glyphId: 'id-e-ss03', name: 'e.ss03' },
            {
                glyphId: 'id-adieresis-ss03',
                name: 'adieresis.ss03',
                componentIds: ['id-a-ss03', 'id-dieresiscomb']
            },
            {
                glyphId: 'id-aacute-ss03',
                name: 'aacute.ss03',
                componentIds: ['id-a-ss03', 'id-acutecomb']
            },
            {
                glyphId: 'id-ae-ss03',
                name: 'ae.ss03',
                componentIds: ['id-a-ss03', 'id-e-ss03']
            },
            {
                glyphId: 'id-adieresis-ss04',
                name: 'adieresis.ss04',
                componentIds: ['id-a-ss04', 'id-dieresiscomb']
            },
            { glyphId: 'id-dieresiscomb', name: 'dieresiscomb' },
            { glyphId: 'id-acutecomb', name: 'acutecomb' },
            { glyphId: 'id-g-ss03', name: 'g.ss03' }
        ];
        const fromA = computeSparseHydrationPartition({
            seedIds: ['id-a'],
            layoutIds: ['id-a-ss03', 'id-a-ss04'],
            edges: {},
            catalog
        });
        expect(fromA.workingIds).toEqual(
            expect.arrayContaining([
                'id-a',
                'id-adieresis',
                'id-aacute',
                'id-ae',
                'id-a-ss03',
                'id-a-ss04',
                'id-adieresis-ss03',
                'id-aacute-ss03',
                'id-ae-ss03',
                'id-e-ss03',
                'id-adieresis-ss04',
                'id-dieresiscomb',
                'id-acutecomb',
                'id-e'
            ])
        );
        expect(fromA.workingIds).not.toContain('id-g-ss03');
        expect(
            computeSparseHydrationPartition({
                seedIds: ['id-a'],
                edges: {},
                catalog
            }).workingIds
        ).not.toEqual(
            expect.arrayContaining([
                'id-a-ss03',
                'id-adieresis-ss03',
                'id-aacute-ss03'
            ])
        );
        expect(
            closeReverseComponentNamesFromDeps({
                edges: {},
                seedNames: ['a.ss03'],
                catalog
            }).sort()
        ).toEqual(['aacute.ss03', 'adieresis.ss03', 'ae.ss03'].sort());
    });

    it('replans a resident seed when a new composite or base edge arrives', () => {
        const a = 'id-a';
        const composite = 'id-adieresis';
        const newcomp = 'id-newcomp';
        const inheritor = 'id-a-wide';
        const newbase = 'id-newbase';
        const catalog = [
            { glyphId: a, name: 'a' },
            { glyphId: composite, name: 'adieresis' },
            { glyphId: newcomp, name: 'newcomp' },
            { glyphId: inheritor, name: 'a.wide' },
            { glyphId: newbase, name: 'newbase' }
        ];
        const downstream = {
            [newcomp]: { [a]: 'component' },
            [inheritor]: { [a]: 'metrics-key' },
            [composite]: { [a]: 'component' }
        };
        const fromResidentBase = computeSparseHydrationPartition({
            seedIds: [a],
            previousWorkingIds: [a],
            edges: downstream,
            catalog
        });
        expect(fromResidentBase.workingIds).toEqual(
            expect.arrayContaining([a, newcomp, composite])
        );
        expect(fromResidentBase.workingIds).not.toContain(inheritor);
        expect(fromResidentBase.hiddenIds).toContain(inheritor);
        expect(fromResidentBase.loadIds).toContain(inheritor);

        const forward = computeSparseHydrationPartition({
            seedIds: [composite],
            previousWorkingIds: [composite],
            edges: {
                [composite]: { [a]: 'component', [newbase]: 'component' }
            },
            catalog
        });
        expect(forward.loadIds).toEqual(
            expect.arrayContaining([composite, a, newbase])
        );

        const previousOnly = computeSparseHydrationPartition({
            seedIds: [],
            previousWorkingIds: [a, composite],
            edges: {
                ...downstream,
                [composite]: { [a]: 'component', [newbase]: 'component' }
            },
            catalog
        });
        expect(previousOnly.workingIds).toEqual(
            expect.arrayContaining([a, composite])
        );
        expect(previousOnly.workingIds).not.toContain(newcomp);
        // `a` stays editable, so its sidebearing inheritor must stay resident.
        expect(previousOnly.hiddenIds).toContain(inheritor);
        expect(previousOnly.loadIds).not.toContain(newbase);
        expect(previousOnly.loadIds).not.toContain(newcomp);
    });

    it('hydrates a new GSUB alternate of a resident seed and not of the reverse set', () => {
        const catalog = [
            { glyphId: 'id-a', name: 'a' },
            { glyphId: 'id-a-ss01', name: 'a.ss01' },
            { glyphId: 'id-mark', name: 'ss01mark' },
            { glyphId: 'id-adieresis', name: 'adieresis' },
            { glyphId: 'id-adieresis-alt', name: 'adieresis.alt' }
        ];
        const edges = {
            'id-adieresis': { 'id-a': 'component' },
            'id-a-ss01': { 'id-mark': 'component' }
        };
        const fontJson = {
            glyphCatalog: Object.fromEntries(
                catalog.map((entry) => [entry.glyphId, entry])
            ),
            features: {
                features: [
                    ['ss01', { code: 'sub a by a.ss01;' }],
                    ['salt', { code: 'sub adieresis by adieresis.alt;' }]
                ]
            }
        };
        const before = resolveHydrationSeeds({
            fontJson: {
                ...fontJson,
                features: { features: [] }
            },
            glyphNames: ['a']
        });
        expect(before.layoutIds).not.toContain('id-a-ss01');

        const resolved = resolveHydrationSeeds({
            fontJson,
            glyphNames: ['a']
        });
        expect(resolved.seedIds).toEqual(['id-a']);
        expect(resolved.layoutIds).toContain('id-a-ss01');
        expect(resolved.layoutIds).not.toContain('id-adieresis-alt');

        const partition = computeSparseHydrationPartition({
            seedIds: resolved.seedIds,
            layoutIds: resolved.layoutIds,
            previousWorkingIds: ['id-a'],
            edges,
            catalog
        });
        expect(partition.workingIds).toEqual(
            expect.arrayContaining([
                'id-a',
                'id-a-ss01',
                'id-mark',
                'id-adieresis'
            ])
        );
        expect(partition.workingIds).not.toContain('id-adieresis-alt');
        expect(partition.loadIds).not.toContain('id-adieresis-alt');

        const emptySeeds = resolveHydrationSeeds({
            fontJson,
            glyphNames: []
        });
        expect(emptySeeds).toEqual({ seedIds: [], layoutIds: [] });
        const undiscovered = computeSparseHydrationPartition({
            seedIds: emptySeeds.seedIds,
            layoutIds: emptySeeds.layoutIds,
            previousWorkingIds: ['id-a'],
            edges,
            catalog
        });
        expect(undiscovered.workingIds).not.toContain('id-a-ss01');
        expect(undiscovered.loadIds).not.toContain('id-mark');
        expect(undiscovered.loadIds).not.toContain('id-adieresis-alt');
    });

    it('loads a layout-alt sidebearing stem hidden instead of reverse-closing Latin', () => {
        const a = 'id-a';
        const ss03 = 'id-a-ss03';
        const o = 'id-o';
        const d = 'id-d';
        const e = 'id-e';
        const adieresis = 'id-adieresis';
        const oacute = 'id-oacute';
        const catalog = [
            { glyphId: a, name: 'a' },
            { glyphId: ss03, name: 'a.ss03' },
            { glyphId: o, name: 'o' },
            { glyphId: d, name: 'd' },
            { glyphId: e, name: 'e' },
            { glyphId: adieresis, name: 'adieresis' },
            { glyphId: oacute, name: 'oacute' }
        ];
        const partition = computeSparseHydrationPartition({
            seedIds: [a],
            layoutIds: [ss03],
            edges: {
                [ss03]: { [o]: 'both' },
                [adieresis]: { [a]: 'component' },
                [d]: { [o]: 'both' },
                [e]: { [o]: 'both' },
                [oacute]: { [o]: 'component' }
            },
            catalog
        });
        expect(partition.workingIds).toEqual(
            expect.arrayContaining([a, ss03, adieresis])
        );
        expect(partition.workingIds).not.toContain(o);
        expect(partition.hiddenIds).toContain(o);
        expect(partition.loadIds).toContain(o);
        expect(partition.workingIds).not.toEqual(
            expect.arrayContaining([d, e, oacute])
        );
        expect(partition.loadIds).not.toEqual(
            expect.arrayContaining([d, e, oacute])
        );
        expect(
            computeSparseHydrationPartition({
                seedIds: [a],
                layoutIds: [ss03],
                previousWorkingIds: [a, ss03, o],
                edges: {
                    [ss03]: { [o]: 'both' },
                    [adieresis]: { [a]: 'component' },
                    [d]: { [o]: 'both' },
                    [e]: { [o]: 'both' },
                    [oacute]: { [o]: 'component' }
                },
                catalog
            }).workingIds
        ).not.toContain(o);
    });

    it('uses stored catalog componentIds when font-deps edges are empty', () => {
        const catalog = [
            { glyphId: 'id-a', name: 'a' },
            { glyphId: 'id-comb', name: 'dieresiscomb' },
            {
                glyphId: 'id-adi',
                name: 'adieresis',
                componentIds: ['id-a', 'id-comb']
            }
        ];
        const partition = computeSparseHydrationPartition({
            seedIds: ['id-a'],
            edges: {},
            catalog
        });
        expect(partition.workingIds.sort()).toEqual(
            ['id-a', 'id-adi', 'id-comb'].sort()
        );
    });

    it('rebuilds font-deps only when every catalog glyph body is loaded', () => {
        const fontJson = {
            upm: 1000,
            glyphs: [
                {
                    id: 'a-id',
                    name: 'a',
                    rightMetricsKey: 'n'
                },
                {
                    id: 'n-id',
                    name: 'n',
                    layers: []
                },
                {
                    id: 'adieresis-id',
                    name: 'adieresis',
                    layers: [{ shapes: [{ reference: 'a' }] }]
                }
            ]
        };
        applyCloudOwnedData(fontJson);
        const depsDoc = new Y.Doc();
        const depsMap = depsDoc.getMap('deps');
        expect(
            writeCompleteFontDepsIfLoaded(depsMap, {
                ...fontJson,
                glyphs: [fontJson.glyphs[0]]
            })
        ).toBe(false);
        expect(readFontDepsIndex(depsMap).edges).toEqual({});
        expect(writeCompleteFontDepsIfLoaded(depsMap, fontJson)).toBe(true);
        const { edges } = readFontDepsIndex(depsMap);
        expect(edges['a-id']['n-id']).toBe('metrics-key');
        expect(edges['adieresis-id']['a-id']).toBe('component');
        depsDoc.destroy();
    });

    it('forward-closes after reverse so composites keep their components', () => {
        const a = 'id-a';
        const dieresis = 'id-dieresis';
        const adieresis = 'id-adieresis';
        const hydrate = computeSparseHydrationSet({
            seedIds: [a],
            edges: {
                [adieresis]: { [a]: 'component', [dieresis]: 'component' }
            }
        });
        expect(hydrate).toEqual(
            expect.arrayContaining([a, adieresis, dieresis])
        );
        expect(
            glyphIdsForSparseHydration({
                catalogIds: [a, adieresis, dieresis],
                seedIds: [a],
                edges: {
                    [adieresis]: { [a]: 'component', [dieresis]: 'component' }
                }
            })
        ).toEqual(expect.arrayContaining([a, adieresis, dieresis]));
    });

    it('names reverse composites from font-deps without reading glyph bodies', () => {
        const catalog = [
            { glyphId: 'id-a', name: 'a' },
            { glyphId: 'id-adieresis', name: 'adieresis' },
            { glyphId: 'id-dieresiscomb', name: 'dieresiscomb' }
        ];
        expect(
            closeReverseComponentNamesFromDeps({
                seedNames: ['a'],
                catalog,
                edges: {
                    'id-adieresis': {
                        'id-a': 'component',
                        'id-dieresiscomb': 'component'
                    }
                }
            }).sort()
        ).toEqual(['adieresis']);
    });

    it('follows nested component trees into working, not hidden', () => {
        const adieresis = 'id-adieresis';
        const a = 'id-a';
        const comb = 'id-dotaccentcomb';
        const accent = 'id-dotaccent';
        const n = 'id-n';
        const partition = computeSparseHydrationPartition({
            seedIds: [adieresis],
            catalog: [
                { glyphId: adieresis, name: 'adieresis' },
                { glyphId: a, name: 'a' },
                { glyphId: comb, name: 'dotaccentcomb' },
                { glyphId: accent, name: 'dotaccent' },
                { glyphId: n, name: 'n' }
            ],
            edges: {
                [adieresis]: { [a]: 'component', [comb]: 'component' },
                [comb]: { [accent]: 'component' },
                [a]: { [n]: 'metrics-key' }
            }
        });
        expect(partition.workingIds.sort()).toEqual(
            [adieresis, a, comb, accent].sort()
        );
        expect(partition.hiddenIds).toEqual([n]);
        expect(partition.workingIds).not.toContain(n);
    });

    it('keeps reverse font-deps rows when a sparse glyph array cannot rebuild', () => {
        const fontJson = {
            glyphs: [
                { id: 'a-id', name: 'a', layers: [] },
                {
                    id: 'adieresis-id',
                    name: 'adieresis',
                    layers: [{ shapes: [{ reference: 'a' }] }]
                }
            ]
        };
        applyCloudOwnedData(fontJson);
        const depsDoc = new Y.Doc();
        const depsMap = depsDoc.getMap('deps');
        writeFontDepsYMap(depsMap, buildFontDepsIndex(fontJson));
        expect(readFontDepsIndex(depsMap).edges['adieresis-id']['a-id']).toBe(
            'component'
        );
        expect(
            writeCompleteFontDepsIfLoaded(depsMap, {
                ...fontJson,
                glyphs: [fontJson.glyphs[0]]
            })
        ).toBe(false);
        expect(readFontDepsIndex(depsMap).edges['adieresis-id']['a-id']).toBe(
            'component'
        );
        depsDoc.destroy();
    });

    it('maps text= characters to cmap seeds and layout alts, or nothing when empty', () => {
        const fontJson = {
            features: {
                features: [
                    ['ss03', { code: 'sub a by a.ss03;\nsub g by g.ss03;\n' }]
                ]
            },
            [CORE_GLYPH_CATALOG_KEY]: {
                'id-a': {
                    glyphId: 'id-a',
                    name: 'a',
                    codepoints: [97],
                    deleted: false
                },
                'id-n': {
                    glyphId: 'id-n',
                    name: 'n',
                    codepoints: [110],
                    deleted: false
                },
                'id-a-ss03': {
                    glyphId: 'id-a-ss03',
                    name: 'a.ss03',
                    codepoints: [],
                    deleted: false
                },
                'id-g-ss03': {
                    glyphId: 'id-g-ss03',
                    name: 'g.ss03',
                    codepoints: [],
                    deleted: false
                }
            },
            [CORE_CODEPOINT_INDEX_KEY]: {
                97: ['id-a'],
                110: ['id-n']
            }
        };
        expect(seedGlyphIdsFromText(fontJson, '')).toEqual([]);
        expect(sparseHydrationSeedsFromText(fontJson, '').seedIds).toEqual([]);
        expect(seedGlyphIdsFromText(fontJson, 'na')).toEqual(['id-n', 'id-a']);
        expect(sparseHydrationSeedsFromText(fontJson, 'a')).toEqual({
            seedIds: ['id-a'],
            layoutIds: ['id-a-ss03']
        });
        expect(
            resolveHydrationSeeds({
                fontJson,
                text: 'a',
                glyphNames: ['n']
            })
        ).toEqual({
            seedIds: ['id-a', 'id-n'],
            layoutIds: ['id-a-ss03']
        });
        expect(resolveHydrationSeeds({ fontJson, text: '' }).seedIds).toEqual(
            []
        );
        expect(
            computeSparseHydrationPartition({
                seedIds: ['id-a'],
                layoutIds: ['id-a-ss03'],
                edges: {
                    'id-a': { 'id-n': 'metrics-key' }
                }
            }).hiddenIds
        ).toEqual(['id-n']);
    });

    it('loads nothing when seedIds are empty', () => {
        expect(
            glyphIdsForSparseHydration({
                catalogIds: ['id-a', 'id-z'],
                seedIds: [],
                edges: {}
            })
        ).toEqual([]);
    });

    it('adds layout substitution targets of the seed, not the rest of the lookup', () => {
        expect(
            layoutSubstitutionIdsFromFeatureCode({
                featureCode:
                    'feature ss03 { sub a by a.ss03; sub g by g.ss03; } ss03; feature ss04 { sub a by a.ss04; sub l by l.ss04; } ss04;',
                seedIds: ['id-a'],
                catalog: [
                    { glyphId: 'id-a', name: 'a' },
                    { glyphId: 'id-a-ss03', name: 'a.ss03' },
                    { glyphId: 'id-a-ss04', name: 'a.ss04' },
                    { glyphId: 'id-g-ss03', name: 'g.ss03' },
                    { glyphId: 'id-l-ss04', name: 'l.ss04' }
                ]
            }).sort()
        ).toEqual(['id-a-ss03', 'id-a-ss04']);
    });

    it('closes Arabic ccmp then init/medi/fina without pulling unrelated ss03 letters', () => {
        const catalog = [
            { glyphId: 'id-beh', name: 'beh-ar' },
            { glyphId: 'id-dotless', name: 'behDotless-ar' },
            { glyphId: 'id-dot', name: 'dotbelow-ar' },
            { glyphId: 'id-init', name: 'behDotless-ar.init' },
            { glyphId: 'id-medi', name: 'behDotless-ar.medi' },
            { glyphId: 'id-fina', name: 'behDotless-ar.fina' },
            { glyphId: 'id-noon', name: 'noonghunna-ar' },
            { glyphId: 'id-g', name: 'g' },
            { glyphId: 'id-g-ss03', name: 'g.ss03' }
        ];
        const layout = closeLayoutSubstitutionsFromFeatureCode({
            featureCode: `
                feature ccmp { sub beh-ar by behDotless-ar dotbelow-ar; } ccmp;
                feature init { sub [behDotless-ar noonghunna-ar] by behDotless-ar.init; } init;
                feature medi { sub [behDotless-ar noonghunna-ar] by behDotless-ar.medi; } medi;
                feature fina { sub behDotless-ar by behDotless-ar.fina; } fina;
                feature ss03 { sub g by g.ss03; } ss03;
            `,
            seedIds: ['id-beh'],
            catalog
        });
        expect(layout.sort()).toEqual(
            ['id-dotless', 'id-dot', 'id-init', 'id-medi', 'id-fina'].sort()
        );
        expect(layout).not.toContain('id-g-ss03');
        expect(layout).not.toContain('id-noon');
    });

    it('recursively closes nested mark components', () => {
        expect(
            closeForwardComponentIds({
                glyphs: [
                    {
                        id: 'id-edieresis',
                        name: 'edieresis',
                        layers: [
                            {
                                shapes: [
                                    { reference: 'e' },
                                    { reference: 'dieresiscomb' }
                                ]
                            }
                        ]
                    },
                    {
                        id: 'id-dieresiscomb',
                        name: 'dieresiscomb',
                        layers: [
                            {
                                shapes: [
                                    { reference: 'dotaccentcomb' },
                                    { data: { reference: 'dotaccentcomb' } }
                                ]
                            }
                        ]
                    },
                    {
                        id: 'id-dotbelow',
                        name: 'dotbelow-ar',
                        layers: [{ shapes: [{ reference: 'dotabove-ar' }] }]
                    }
                ],
                catalog: [
                    { glyphId: 'id-edieresis', name: 'edieresis' },
                    { glyphId: 'id-e', name: 'e' },
                    { glyphId: 'id-dieresiscomb', name: 'dieresiscomb' },
                    { glyphId: 'id-dotaccentcomb', name: 'dotaccentcomb' },
                    { glyphId: 'id-dotbelow', name: 'dotbelow-ar' },
                    { glyphId: 'id-dotabove', name: 'dotabove-ar' }
                ],
                seedIds: ['id-edieresis', 'id-dotbelow']
            }).sort()
        ).toEqual(
            [
                'id-edieresis',
                'id-e',
                'id-dieresiscomb',
                'id-dotaccentcomb',
                'id-dotbelow',
                'id-dotabove'
            ].sort()
        );
        expect(
            closeComponentNamesFromFontJson({
                fontJson: {
                    glyphs: [
                        {
                            name: 'dotbelow-ar',
                            layers: [{ shapes: [{ reference: 'dotabove-ar' }] }]
                        },
                        {
                            name: 'dotabove-ar',
                            layers: []
                        }
                    ]
                },
                seedNames: ['dotbelow-ar']
            })
        ).toEqual(['dotabove-ar']);
    });

    it('closes Fustat-style tab/newline init rules and ccmp decompositions', () => {
        const catalog = [
            { glyphId: 'id-beh', name: 'beh-ar' },
            { glyphId: 'id-dotless', name: 'behDotless-ar' },
            { glyphId: 'id-dot', name: 'dotbelow-ar' },
            { glyphId: 'id-init', name: 'behDotless-ar.init' },
            { glyphId: 'id-medi', name: 'behDotless-ar.medi' },
            { glyphId: 'id-fina', name: 'behDotless-ar.fina' },
            { glyphId: 'id-high', name: 'behDotless-ar.init.high' },
            { glyphId: 'id-medi-high', name: 'behDotless-ar.medi.high' },
            { glyphId: 'id-noon', name: 'noonghunna-ar' },
            { glyphId: 'id-maksura', name: 'alefMaksura-ar' },
            { glyphId: 'id-g', name: 'g' },
            { glyphId: 'id-g-ss03', name: 'g.ss03' }
        ];
        const featureCode = afdkoFeatureCodeFromFontJson({
            features: {
                classes: {},
                prefixes: {},
                features: [
                    [
                        'ccmp',
                        {
                            code: ' sub beh-ar\t\t\t\t\t\t\t\t\tby behDotless-ar dotbelow-ar;\n'
                        }
                    ],
                    [
                        'init',
                        {
                            code: ' lookup center_marks;\n\n sub [behDotless-ar\tnoonghunna-ar alefMaksura-ar]\n\t\t\t\t\t\t\t\t\t\t\tby behDotless-ar.init;\n'
                        }
                    ],
                    [
                        'medi',
                        {
                            code: ' sub [behDotless-ar\tnoonghunna-ar alefMaksura-ar]\n\t\t\t\t\t\t\t\t\t\t\tby behDotless-ar.medi;\n'
                        }
                    ],
                    [
                        'fina',
                        {
                            code: ' sub behDotless-ar\t\t\t\t\t\t\tby behDotless-ar.fina;\n'
                        }
                    ],
                    [
                        'rlig',
                        {
                            code: " lookup high_tooth {\n lookupflag IgnoreMarks;\n rsub [behDotless-ar.init behDotless-ar.medi]'\n      [behDotless-ar.medi behDotless-ar.fina noonghunna-ar.fina]\n   by [behDotless-ar.init.high behDotless-ar.medi.high];\n} high_tooth;\n"
                        }
                    ],
                    ['ss03', { code: 'sub g by g.ss03;\n' }]
                ]
            }
        });
        const layout = closeLayoutSubstitutionsFromFeatureCode({
            featureCode,
            seedIds: ['id-beh'],
            catalog
        });
        expect(layout.sort()).toEqual(
            [
                'id-dotless',
                'id-dot',
                'id-init',
                'id-medi',
                'id-fina',
                'id-high',
                'id-medi-high'
            ].sort()
        );
        expect(layout).not.toContain('id-g-ss03');
    });

    it('maps URL text ë and Arabic letters through cmap plus FEA close', () => {
        const fontJson = {
            features: {
                features: [
                    [
                        'ccmp',
                        { code: 'sub beh-ar by behDotless-ar dotbelow-ar;\n' }
                    ],
                    [
                        'init',
                        {
                            code: 'sub [behDotless-ar noonghunna-ar] by behDotless-ar.init;\n'
                        }
                    ],
                    [
                        'medi',
                        {
                            code: 'sub [behDotless-ar noonghunna-ar] by behDotless-ar.medi;\n'
                        }
                    ],
                    [
                        'fina',
                        { code: 'sub behDotless-ar by behDotless-ar.fina;\n' }
                    ]
                ]
            },
            [CORE_GLYPH_CATALOG_KEY]: {
                'id-e': {
                    glyphId: 'id-e',
                    name: 'e',
                    codepoints: [101],
                    deleted: false
                },
                'id-edieresis': {
                    glyphId: 'id-edieresis',
                    name: 'edieresis',
                    codepoints: [235],
                    deleted: false
                },
                'id-beh': {
                    glyphId: 'id-beh',
                    name: 'beh-ar',
                    codepoints: [1576],
                    deleted: false
                },
                'id-dotless': {
                    glyphId: 'id-dotless',
                    name: 'behDotless-ar',
                    codepoints: [],
                    deleted: false
                },
                'id-dot': {
                    glyphId: 'id-dot',
                    name: 'dotbelow-ar',
                    codepoints: [],
                    deleted: false
                },
                'id-init': {
                    glyphId: 'id-init',
                    name: 'behDotless-ar.init',
                    codepoints: [],
                    deleted: false
                },
                'id-medi': {
                    glyphId: 'id-medi',
                    name: 'behDotless-ar.medi',
                    codepoints: [],
                    deleted: false
                },
                'id-fina': {
                    glyphId: 'id-fina',
                    name: 'behDotless-ar.fina',
                    codepoints: [],
                    deleted: false
                }
            },
            [CORE_CODEPOINT_INDEX_KEY]: {
                235: ['id-edieresis'],
                1576: ['id-beh']
            }
        };
        expect(sparseHydrationSeedsFromText(fontJson, 'ëب')).toEqual({
            seedIds: ['id-edieresis', 'id-beh'],
            layoutIds: ['id-dotless', 'id-dot', 'id-init', 'id-medi', 'id-fina']
        });
    });

    it('reads Y.Doc [tag, codeString] feature tuples including ccmp', () => {
        const catalog = [
            { glyphId: 'id-beh', name: 'beh-ar' },
            { glyphId: 'id-dotless', name: 'behDotless-ar' },
            { glyphId: 'id-dot', name: 'dotbelow-ar' },
            { glyphId: 'id-init', name: 'behDotless-ar.init' }
        ];
        const featureCode = afdkoFeatureCodeFromFontJson({
            features: {
                classes: { Letters: 'behDotless-ar' },
                prefixes: {
                    Lookups: 'lookup x { sub beh-ar by beh-ar; } x;\n'
                },
                features: [
                    ['ccmp', 'sub beh-ar by behDotless-ar dotbelow-ar;'],
                    ['init', 'sub [behDotless-ar] by behDotless-ar.init;']
                ]
            }
        });
        expect(featureCode).toContain(
            'sub beh-ar by behDotless-ar dotbelow-ar;'
        );
        expect(featureCode).toContain('by behDotless-ar.init;');
        expect(
            closeLayoutSubstitutionsFromFeatureCode({
                featureCode,
                seedIds: ['id-beh'],
                catalog
            }).sort()
        ).toEqual(['id-dot', 'id-dotless', 'id-init']);
    });

    it('does not pull ordn ligature partners from a Latin letter seed', () => {
        const catalog = [
            { glyphId: 'id-a', name: 'a' },
            { glyphId: 'id-o', name: 'o' },
            { glyphId: 'id-A', name: 'A' },
            { glyphId: 'id-N', name: 'N' },
            { glyphId: 'id-one', name: 'one' },
            { glyphId: 'id-zero', name: 'zero' },
            { glyphId: 'id-ordf', name: 'ordfeminine' },
            { glyphId: 'id-numero', name: 'numero' },
            { glyphId: 'id-period', name: 'period' },
            { glyphId: 'id-dieresiscomb', name: 'dieresiscomb' },
            { glyphId: 'id-adieresis', name: 'adieresis' }
        ];
        const featureCode = `
feature ordn {
  sub [zero one two three four five six seven eight nine] [A a] by ordfeminine;
  sub N o period by numero;
} ordn;
feature ccmp { sub a dieresiscomb by adieresis; } ccmp;
`;
        const layout = layoutGlyphIdsFromFeatureCode({
            featureCode,
            seedIds: ['id-a', 'id-o'],
            catalog
        });
        for (const id of [
            'id-one',
            'id-zero',
            'id-A',
            'id-N',
            'id-numero',
            'id-period'
        ]) {
            expect(layout).not.toContain(id);
        }
        const jsClosed = closeLayoutSubstitutionsFromFeatureCode({
            featureCode,
            seedIds: ['id-a', 'id-o'],
            catalog
        });
        for (const id of [
            'id-one',
            'id-zero',
            'id-A',
            'id-N',
            'id-numero',
            'id-period'
        ]) {
            expect(jsClosed).not.toContain(id);
        }
        expect(
            closeLayoutSubstitutionsFromFeatureCode({
                featureCode:
                    'feature ccmp { sub a dieresiscomb by adieresis; } ccmp;',
                seedIds: ['id-a'],
                catalog
            })
        ).toEqual([]);
    });

    it('adds layout glyphs from lookups that mention a seed, not the reverse set', () => {
        const layout = layoutGlyphIdsFromFeatureCode({
            featureCode:
                'lookup liga { sub a by a.alt; } liga; lookup other { sub z by z.alt; } other;',
            seedIds: ['id-a'],
            catalog: [
                { glyphId: 'id-a', name: 'a' },
                { glyphId: 'id-a-alt', name: 'a.alt' },
                { glyphId: 'id-z', name: 'z' },
                { glyphId: 'id-z-alt', name: 'z.alt' }
            ],
            closeLayoutFromFea: (_code, _names, seedNames) =>
                seedNames.includes('a') ? ['a', 'a.alt'] : []
        });
        expect(layout).toEqual(['id-a-alt']);
        expect(layout).not.toContain('id-z-alt');
        expect(() =>
            layoutGlyphIdsFromFeatureCode({
                featureCode: 'lookup liga { sub a by a.alt; } liga;',
                seedIds: ['id-a'],
                catalog: [
                    { glyphId: 'id-a', name: 'a' },
                    { glyphId: 'id-a-alt', name: 'a.alt' }
                ],
                closeLayoutFromFea: null
            })
        ).toThrow(/close_layout_from_fea is required/);
        expect(
            layoutGlyphIdsFromFeatureCode({
                featureCode: 'feature liga { sub a by a.alt; } liga;',
                seedIds: ['id-a'],
                catalog: [
                    { glyphId: 'id-a', name: 'a' },
                    { glyphId: 'id-a-alt', name: 'a.alt' }
                ]
            })
        ).toEqual(['id-a-alt']);
    });
});

describe('shard size gate', () => {
    it('warns at 75% and blocks at 5MB', () => {
        expect(classifyShardByteLength(WARNING_SHARD_BYTES)).toBe('warning');
        expect(classifyShardByteLength(MAX_SHARD_BYTES)).toBe('blocked');
        const gate = evaluateShardSizes([
            { documentId: FONT_CORE_DOCUMENT_ID, byteLength: MAX_SHARD_BYTES }
        ]);
        expect(gate.canSave).toBe(false);
        expect(gate.blocking).toHaveLength(1);
    });

    it('refuses rebaseline that would drop unsent updates and implicit history truncation', () => {
        const {
            evaluateLiveShardMemory,
            assertSafeRebaseline
        } = require('../js/filesystem-plugins/cloud-shard-limits');
        expect(
            evaluateLiveShardMemory({
                pendingUnsentBytes: 12,
                dropUnsent: false
            }).canRebaseline
        ).toBe(true);
        expect(() =>
            assertSafeRebaseline({
                pendingUnsentBytes: 12,
                dropUnsent: true
            })
        ).toThrow(/unsent updates/);
        expect(() =>
            assertSafeRebaseline({
                truncateHistory: true,
                explicitHistoryTruncation: false
            })
        ).toThrow(/explicit/);
    });
});

describe('font-deps two-client repair', () => {
    const Y = require('yjs');
    const {
        writeFontDepsYMap,
        patchSourceEdges,
        readFontDepsIndex
    } = require('../js/filesystem-plugins/cloud-font-deps');

    it('repairs one source map from the converged glyph body without dropping concurrent edges', () => {
        const docA = new Y.Doc();
        const docB = new Y.Doc();
        writeFontDepsYMap(docA.getMap('deps'), {
            edges: {
                'id-a': { 'id-b': 'component' }
            },
            sourceRevision: { 'id-a': 'rev-1' }
        });
        Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));

        docA.transact(() => {
            patchSourceEdges(
                docA.getMap('deps'),
                'id-a',
                { 'id-b': 'component', 'id-c': 'metrics-key' },
                'rev-2'
            );
        });
        docB.transact(() => {
            patchSourceEdges(
                docB.getMap('deps'),
                'id-d',
                { 'id-a': 'component' },
                'rev-d'
            );
        });
        Y.applyUpdate(
            docA,
            Y.encodeStateAsUpdate(docB, Y.encodeStateVector(docA))
        );
        Y.applyUpdate(
            docB,
            Y.encodeStateAsUpdate(docA, Y.encodeStateVector(docB))
        );

        const merged = readFontDepsIndex(docA.getMap('deps'));
        expect(merged.edges['id-a']['id-b']).toBe('component');
        expect(merged.edges['id-a']['id-c']).toBe('metrics-key');
        expect(merged.edges['id-d']['id-a']).toBe('component');
        expect(readFontDepsIndex(docB.getMap('deps'))).toEqual(merged);
    });

    it('UUID edge maps cost more Yjs Items than a packed LWW row', () => {
        const sources = 200;
        const edges = {};
        const sourceRevision = {};
        for (let i = 0; i < sources; i++) {
            edges[`source-${i}`] = { [`target-${i}`]: 'component' };
            sourceRevision[`source-${i}`] = `rev-${i}`;
        }
        const uuidDoc = new Y.Doc({ gc: true });
        writeFontDepsYMap(uuidDoc.getMap('deps'), { edges, sourceRevision });
        const packedDoc = new Y.Doc({ gc: true });
        const packed = packedDoc.getMap('deps');
        for (let i = 0; i < sources; i++) {
            packed.set(`source-${i}`, `target-${i}:component`);
        }
        const uuidItems = countYDocItems(uuidDoc);
        const packedItems = countYDocItems(packedDoc);
        expect(uuidItems).toBeGreaterThan(packedItems);
        expect(uuidItems).toBeGreaterThanOrEqual(sources * 2);
        uuidDoc.destroy();
        packedDoc.destroy();
    });

    it('removes stale extra edges when the glyph body no longer references them', () => {
        const doc = new Y.Doc();
        const depsMap = doc.getMap('deps');
        patchSourceEdges(
            depsMap,
            'id-a',
            { 'id-stale': 'component', 'id-keep': 'component' },
            'rev-1'
        );
        patchSourceEdges(
            depsMap,
            'id-a',
            buildFontDepsForGlyph(
                {
                    id: 'id-a',
                    layers: [{ shapes: [{ reference: 'keep' }] }]
                },
                [
                    { glyphId: 'id-a', name: 'a' },
                    { glyphId: 'id-stale', name: 'stale' },
                    { glyphId: 'id-keep', name: 'keep' }
                ]
            ),
            'rev-2'
        );
        const repaired = readFontDepsIndex(depsMap);
        expect(repaired.edges['id-a']['id-keep']).toBe('component');
        expect(repaired.edges['id-a']['id-stale']).toBeUndefined();
        expect(repaired.sourceRevision['id-a']).toBe('rev-2');
    });
});

describe('cloud document set', () => {
    it('encodes independent shards and routes glyph paths', () => {
        const set = new CloudDocumentSet();
        set.initFromFontJson({
            upm: 1000,
            glyphs: [{ name: 'A', codepoints: [65], layers: [] }]
        });
        const encoded = set.encodeAll();
        expect(
            encoded.some((shard) => shard.documentId === FONT_CORE_DOCUMENT_ID)
        ).toBe(true);
        expect(
            encoded.some((shard) => shard.documentId.startsWith('glyph:'))
        ).toBe(true);
        const assembled = set.assembleFontJson();
        expect(assembled.glyphs[0].name).toBe('A');
        expect(assembled.glyphs[0].id).toBeTruthy();
        set.destroy();
    });

    it('does not assemble leftover font-core glyph bodies as hydrated', () => {
        const leftover = new Y.Doc({ gc: false });
        jsonToYDoc(
            {
                upm: 1000,
                glyphs: [
                    { name: 'A', id: 'id-A', layers: [] },
                    { name: 'one', id: 'id-one', layers: [] }
                ]
            },
            leftover.getMap('font')
        );
        const set = new CloudDocumentSet();
        set.applyRemoteUpdate(
            FONT_CORE_DOCUMENT_ID,
            Y.encodeStateAsUpdate(leftover)
        );
        leftover.destroy();
        expect(set.assembleFontJson().glyphs).toEqual([]);
        set.destroy();
    });
});

describe('sparse hydration fixed point', () => {
    function encodeGlyphShard(glyph, revision) {
        const doc = new Y.Doc();
        doc.transact(() => {
            fillGlyphYMap(glyph, doc.getMap('glyph'));
            doc.getMap(GLYPH_SYNC_MAP_KEY).set(
                GLYPH_SYNC_REVISION_KEY,
                revision
            );
        });
        return Y.encodeStateAsUpdate(doc);
    }

    function publishedFontWithoutComponentIndex(glyphs) {
        const fontJson = { upm: 1000, masters: [testStation()], glyphs };
        applyCloudOwnedData(fontJson);
        const documentSet = new CloudDocumentSet();
        documentSet.initFromFontJson(fontJson);
        const strippedCatalog = catalogFromCoreJson(
            documentSet.assembleFontJson()
        ).glyphCatalog;
        for (const entry of Object.values(strippedCatalog)) {
            delete entry.componentIds;
        }
        documentSet.coreDoc.transact(() => {
            documentSet.coreDoc
                .getMap('font')
                .set(CORE_GLYPH_CATALOG_KEY, toYType(strippedCatalog));
        });
        documentSet.depsDoc.transact(() => {
            writeFontDepsYMap(documentSet.depsDoc.getMap('deps'), {
                edges: {},
                sourceRevision: {}
            });
        });
        for (const doc of documentSet.glyphDocs.values()) {
            doc.destroy();
        }
        documentSet.glyphDocs.clear();
        const catalog = Object.values(strippedCatalog).map((entry) => ({
            glyphId: entry.glyphId,
            name: entry.name
        }));
        const shards = new Map(
            glyphs.map((glyph) => [
                glyphDocumentId(glyph.id),
                encodeGlyphShard(glyph, `${glyph.name}-rev`)
            ])
        );
        return { documentSet, catalog, shards };
    }

    it('fetches only the seed, then repaired prerequisites, then stops', async () => {
        const aId = 'a-id';
        const acuteId = 'acute-id';
        const zId = 'z-id';
        const catalog = [
            { glyphId: aId, name: 'a' },
            { glyphId: acuteId, name: 'acute' },
            { glyphId: zId, name: 'z' }
        ];
        const glyphA = {
            id: aId,
            name: 'a',
            layers: [
                {
                    id: 'layer-1',
                    width: 600,
                    master: stationLink(),
                    shapes: [{ reference: 'acute' }]
                }
            ]
        };
        const glyphAcute = {
            id: acuteId,
            name: 'acute',
            layers: [
                { id: 'layer-1', width: 600, master: stationLink(), shapes: [] }
            ]
        };
        const glyphZ = {
            id: zId,
            name: 'z',
            layers: [
                { id: 'layer-1', width: 600, master: stationLink(), shapes: [] }
            ]
        };
        const shards = new Map([
            [glyphDocumentId(aId), encodeGlyphShard(glyphA, 'authoritative')],
            [
                glyphDocumentId(acuteId),
                encodeGlyphShard(glyphAcute, 'acute-rev')
            ],
            [glyphDocumentId(zId), encodeGlyphShard(glyphZ, 'z-rev')]
        ]);

        const documentSet = new CloudDocumentSet();
        documentSet.initFromFontJson({
            glyphOrder: ['a'],
            glyphs: [glyphA, glyphAcute, glyphZ]
        });
        for (const doc of documentSet.glyphDocs.values()) {
            doc.destroy();
        }
        documentSet.glyphDocs.clear();
        patchSourceEdges(documentSet.depsDoc.getMap('deps'), aId, {}, 'stale');

        const fetchPassesRecorded = [];
        const result = await hydrateSparseGlyphsToFixedPoint({
            documentSet,
            catalogIds: [aId, acuteId, zId],
            seedIds: [aId],
            catalog,
            fetchGlyphs: async (documentIds) => {
                fetchPassesRecorded.push(documentIds.slice());
                const fetched = new Map();
                for (const documentId of documentIds) {
                    fetched.set(documentId, shards.get(documentId));
                }
                return hydratedShards(fetched);
            }
        });

        expect(result.fetchPasses).toEqual([[aId], [acuteId]]);
        expect(fetchPassesRecorded).toEqual([
            [glyphDocumentId(aId)],
            [glyphDocumentId(acuteId)]
        ]);
        expect(result.loadedIds.sort()).toEqual([aId, acuteId].sort());
        expect(result.loadedIds).not.toContain(zId);
        expect(result.fetchPasses.length).toBeLessThanOrEqual(catalog.length);
        expect(
            documentSet.assembleFontJson().glyphs.map((glyph) => glyph.name)
        ).toEqual(expect.arrayContaining(['a', 'acute']));
        expect(
            readFontDepsIndex(documentSet.depsDoc.getMap('deps')).edges[aId]
        ).toBeUndefined();
        documentSet.destroy();
    });

    it('does not treat leftover deps working ids as hydration seeds', async () => {
        const aId = 'id-a';
        const aUpperId = 'id-A';
        const oneId = 'id-one';
        const catalog = [
            { glyphId: aId, name: 'a' },
            { glyphId: aUpperId, name: 'A' },
            { glyphId: oneId, name: 'one' }
        ];
        const glyphs = catalog.map((entry) => ({
            id: entry.glyphId,
            name: entry.name,
            layers: [
                { id: 'layer-1', width: 600, master: stationLink(), shapes: [] }
            ]
        }));
        const shards = new Map(
            glyphs.map((glyph) => [
                glyphDocumentId(glyph.id),
                encodeGlyphShard(glyph, `${glyph.name}-rev`)
            ])
        );
        const documentSet = new CloudDocumentSet();
        documentSet.initFromFontJson({
            glyphOrder: ['a', 'A', 'one'],
            glyphs
        });
        writeWorkingGlyphIds(documentSet.depsDoc.getMap('deps'), [
            aUpperId,
            oneId
        ]);
        for (const doc of documentSet.glyphDocs.values()) {
            doc.destroy();
        }
        documentSet.glyphDocs.clear();

        const result = await hydrateSparseGlyphsToFixedPoint({
            documentSet,
            catalogIds: catalog.map((entry) => entry.glyphId),
            seedIds: [aId],
            previousWorkingIds: [],
            catalog,
            fetchGlyphs: async (documentIds) => {
                const fetched = new Map();
                for (const documentId of documentIds) {
                    fetched.set(documentId, shards.get(documentId));
                }
                return hydratedShards(fetched);
            }
        });

        expect(result.loadedIds).toEqual([aId]);
        expect(result.loadedIds).not.toEqual(
            expect.arrayContaining([aUpperId, oneId])
        );
        expect(
            readWorkingGlyphIds(documentSet.depsDoc.getMap('deps')).sort()
        ).toEqual([aUpperId, oneId].sort());
        documentSet.destroy();
    });

    it('keeps the sparse working set in memory instead of font-deps', () => {
        const bridge = new PatchSyncEngine();
        bridge.beginSparseWorkingSet(['id-a']);
        expect(bridge.hasSparseWorkingSet()).toBe(true);
        expect(bridge.listSparseWorkingGlyphIds()).toEqual(['id-a']);
        expect(readWorkingGlyphIds(bridge.depsDoc.getMap('deps'))).toEqual([]);
        bridge.replaceSparseWorkingGlyphIds(['id-a', 'id-n']);
        expect(bridge.listSparseWorkingGlyphIds().sort()).toEqual([
            'id-a',
            'id-n'
        ]);
        expect(readWorkingGlyphIds(bridge.depsDoc.getMap('deps'))).toEqual([]);
        bridge.initFromJson({ glyphs: [] });
        expect(bridge.hasSparseWorkingSet()).toBe(false);
        bridge.destroy();
    });

    it('does not refetch when the seed closure is already loaded', async () => {
        const aId = 'id-a';
        const catalog = [{ glyphId: aId, name: 'a' }];
        const documentSet = new CloudDocumentSet();
        documentSet.initFromFontJson({
            glyphs: [
                {
                    id: aId,
                    name: 'a',
                    layers: [
                        {
                            id: 'layer-1',
                            width: 600,
                            master: stationLink(),
                            shapes: []
                        }
                    ]
                }
            ]
        });
        const fetchGlyphs = jest.fn(async () => new Map());
        const result = await hydrateSparseGlyphsToFixedPoint({
            documentSet,
            catalogIds: [aId],
            seedIds: [aId],
            previousWorkingIds: [],
            catalog,
            fetchGlyphs
        });
        expect(fetchGlyphs).not.toHaveBeenCalled();
        expect(result.fetchPasses).toEqual([]);
        expect(result.loadedIds).toEqual([aId]);
        documentSet.destroy();
    });

    it('repairs empty matching-revision deps so composite parts still fetch', async () => {
        const ids = {
            edieresis: 'id-edieresis',
            e: 'id-e',
            dieresiscomb: 'id-dieresiscomb',
            dotaccentcomb: 'id-dotaccentcomb',
            z: 'id-z'
        };
        const catalog = [
            { glyphId: ids.edieresis, name: 'edieresis' },
            { glyphId: ids.e, name: 'e' },
            { glyphId: ids.dieresiscomb, name: 'dieresiscomb' },
            { glyphId: ids.dotaccentcomb, name: 'dotaccentcomb' },
            { glyphId: ids.z, name: 'z' }
        ];
        const glyphs = [
            {
                id: ids.edieresis,
                name: 'edieresis',
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: stationLink(),
                        shapes: [
                            { reference: 'e' },
                            { reference: 'dieresiscomb' }
                        ]
                    }
                ]
            },
            {
                id: ids.e,
                name: 'e',
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: stationLink(),
                        shapes: []
                    }
                ]
            },
            {
                id: ids.dieresiscomb,
                name: 'dieresiscomb',
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: stationLink(),
                        shapes: [
                            { reference: 'dotaccentcomb' },
                            { reference: 'dotaccentcomb' }
                        ]
                    }
                ]
            },
            {
                id: ids.dotaccentcomb,
                name: 'dotaccentcomb',
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: stationLink(),
                        shapes: []
                    }
                ]
            },
            {
                id: ids.z,
                name: 'z',
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: stationLink(),
                        shapes: []
                    }
                ]
            }
        ];
        applyCloudOwnedData({ glyphs });
        const shards = new Map(
            glyphs.map((glyph) => [
                glyphDocumentId(glyph.id),
                encodeGlyphShard(glyph, '0')
            ])
        );
        const documentSet = new CloudDocumentSet();
        documentSet.initFromFontJson({ glyphs });
        for (const doc of documentSet.glyphDocs.values()) {
            doc.destroy();
        }
        documentSet.glyphDocs.clear();
        patchSourceEdges(
            documentSet.depsDoc.getMap('deps'),
            ids.edieresis,
            {},
            '0'
        );

        const result = await hydrateSparseGlyphsToFixedPoint({
            documentSet,
            catalogIds: catalog.map((entry) => entry.glyphId),
            seedIds: [ids.edieresis],
            catalog,
            fetchGlyphs: async (documentIds) => {
                const fetched = new Map();
                for (const documentId of documentIds) {
                    fetched.set(documentId, shards.get(documentId));
                }
                return hydratedShards(fetched);
            }
        });

        expect(result.loadedIds.sort()).toEqual(
            [ids.edieresis, ids.e, ids.dieresiscomb, ids.dotaccentcomb].sort()
        );
        expect(result.workingIds.sort()).toEqual(
            [ids.edieresis, ids.e, ids.dieresiscomb, ids.dotaccentcomb].sort()
        );
        expect(result.hiddenIds).toEqual([]);
        expect(result.loadedIds).not.toContain(ids.z);
        documentSet.destroy();
    });

    it('hydrates a plus metrics ancestors, composites, and layout alts in one download', async () => {
        const ids = {
            a: 'id-a',
            n: 'id-n',
            l: 'id-l',
            e: 'id-e',
            adieresis: 'id-adieresis',
            dieresiscomb: 'id-dieresiscomb',
            aacute: 'id-aacute',
            acutecomb: 'id-acutecomb',
            ntilde: 'id-ntilde',
            tildecomb: 'id-tildecomb',
            lslash: 'id-lslash',
            ae: 'id-ae',
            ss03: 'id-a-ss03',
            z: 'id-z',
            h: 'id-h'
        };
        const glyphs = [
            {
                id: ids.a,
                name: 'a',
                rightMetricsKey: 'n',
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: stationLink(),
                        shapes: []
                    }
                ]
            },
            {
                id: ids.n,
                name: 'n',
                leftMetricsKey: '=l-5',
                rightMetricsKey: '=l-10',
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: stationLink(),
                        shapes: []
                    }
                ]
            },
            {
                id: ids.l,
                name: 'l',
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: stationLink(),
                        shapes: []
                    }
                ]
            },
            {
                id: ids.e,
                name: 'e',
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: stationLink(),
                        shapes: []
                    }
                ]
            },
            {
                id: ids.dieresiscomb,
                name: 'dieresiscomb',
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: stationLink(),
                        shapes: []
                    }
                ]
            },
            {
                id: ids.acutecomb,
                name: 'acutecomb',
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: stationLink(),
                        shapes: []
                    }
                ]
            },
            {
                id: ids.tildecomb,
                name: 'tildecomb',
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: stationLink(),
                        shapes: []
                    }
                ]
            },
            {
                id: ids.adieresis,
                name: 'adieresis',
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: stationLink(),
                        shapes: [
                            { reference: 'a' },
                            { reference: 'dieresiscomb' }
                        ]
                    }
                ]
            },
            {
                id: ids.aacute,
                name: 'aacute',
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: stationLink(),
                        shapes: [{ reference: 'a' }, { reference: 'acutecomb' }]
                    }
                ]
            },
            {
                id: ids.ntilde,
                name: 'ntilde',
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: stationLink(),
                        shapes: [{ reference: 'n' }, { reference: 'tildecomb' }]
                    }
                ]
            },
            {
                id: ids.lslash,
                name: 'lslash',
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: stationLink(),
                        shapes: [{ reference: 'l' }]
                    }
                ]
            },
            {
                id: ids.ae,
                name: 'ae',
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: stationLink(),
                        shapes: [{ reference: 'a' }, { reference: 'e' }]
                    }
                ]
            },
            {
                id: ids.ss03,
                name: 'a.ss03',
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: stationLink(),
                        shapes: []
                    }
                ]
            },
            {
                id: ids.h,
                name: 'h',
                rightMetricsKey: 'n',
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: stationLink(),
                        shapes: []
                    }
                ]
            },
            {
                id: ids.z,
                name: 'z',
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: stationLink(),
                        shapes: []
                    }
                ]
            }
        ];
        const fontJson = {
            upm: 1000,
            masters: [testStation()],
            glyphOrder: ['a'],
            glyphs
        };
        applyCloudOwnedData(fontJson);
        const catalog = glyphs.map((glyph) => ({
            glyphId: glyph.id,
            name: glyph.name
        }));
        const shards = new Map(
            glyphs.map((glyph) => [
                glyphDocumentId(glyph.id),
                encodeGlyphShard(glyph, `${glyph.name}-rev`)
            ])
        );

        const documentSet = new CloudDocumentSet();
        documentSet.initFromFontJson(fontJson);
        for (const doc of documentSet.glyphDocs.values()) {
            doc.destroy();
        }
        documentSet.glyphDocs.clear();

        const fetchPassesRecorded = [];
        const result = await hydrateSparseGlyphsToFixedPoint({
            documentSet,
            catalogIds: catalog.map((entry) => entry.glyphId),
            seedIds: [ids.a],
            layoutIds: [ids.ss03],
            catalog,
            fetchGlyphs: async (documentIds) => {
                fetchPassesRecorded.push(documentIds.slice());
                const fetched = new Map();
                for (const documentId of documentIds) {
                    fetched.set(documentId, shards.get(documentId));
                }
                return hydratedShards(fetched);
            }
        });

        const expectedWorking = [
            ids.a,
            ids.ss03,
            ids.adieresis,
            ids.aacute,
            ids.ae,
            ids.dieresiscomb,
            ids.acutecomb,
            ids.e
        ];
        const expectedHidden = [ids.n, ids.l];
        const expectedLoad = [...expectedWorking, ...expectedHidden];
        expect(result.workingIds.sort()).toEqual(expectedWorking.sort());
        expect(result.hiddenIds.sort()).toEqual(expectedHidden.sort());
        expect(result.loadedIds.sort()).toEqual(expectedLoad.sort());
        expect(result.loadedIds).not.toEqual(
            expect.arrayContaining([
                ids.h,
                ids.ntilde,
                ids.tildecomb,
                ids.lslash,
                ids.z
            ])
        );
        expect(result.fetchPasses).toHaveLength(1);
        expect(fetchPassesRecorded[0].sort()).toEqual(
            expectedLoad.map(glyphDocumentId).sort()
        );
        expect(readWorkingGlyphIds(documentSet.depsDoc.getMap('deps'))).toEqual(
            []
        );

        const promoted = await hydrateSparseGlyphsToFixedPoint({
            documentSet,
            catalogIds: catalog.map((entry) => entry.glyphId),
            seedIds: [ids.a, ids.n],
            layoutIds: [ids.ss03],
            previousWorkingIds: result.workingIds,
            catalog,
            fetchGlyphs: async (documentIds) => {
                fetchPassesRecorded.push(documentIds.slice());
                const fetched = new Map();
                for (const documentId of documentIds) {
                    fetched.set(documentId, shards.get(documentId));
                }
                return hydratedShards(fetched);
            }
        });
        const expectedPromoteFetch = [ids.ntilde, ids.tildecomb, ids.h];
        expect(promoted.fetchPasses).toHaveLength(1);
        expect(promoted.fetchPasses[0].sort()).toEqual(
            expectedPromoteFetch.sort()
        );
        expect(promoted.workingIds).toEqual(
            expect.arrayContaining([
                ...expectedWorking,
                ids.n,
                ids.ntilde,
                ids.tildecomb
            ])
        );
        expect(promoted.workingIds).not.toContain(ids.h);
        expect(promoted.workingIds).not.toContain(ids.l);
        expect(promoted.hiddenIds).toEqual(
            expect.arrayContaining([ids.l, ids.h])
        );
        expect(promoted.hiddenIds).not.toEqual(
            expect.arrayContaining([
                ids.e,
                ids.dieresiscomb,
                ids.acutecomb,
                ids.tildecomb
            ])
        );
        expect(promoted.loadedIds).not.toContain(ids.lslash);
        expect(promoted.loadedIds).not.toContain(ids.z);
        documentSet.destroy();
    });

    it('does not download the catalog to infer composites during sparse hydration', async () => {
        const ids = {
            a: 'id-a',
            adieresis: 'id-adieresis',
            ss03: 'id-a-ss03',
            adieresisSs03: 'id-adieresis-ss03'
        };
        const fillers = Array.from({ length: 40 }, (_, index) => ({
            id: `id-fill-${index}`,
            name: `fill${index}`,
            layers: [
                { id: 'layer-1', width: 600, master: stationLink(), shapes: [] }
            ]
        }));
        const glyphs = [
            {
                id: ids.a,
                name: 'a',
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: stationLink(),
                        shapes: []
                    }
                ]
            },
            {
                id: ids.ss03,
                name: 'a.ss03',
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: stationLink(),
                        shapes: []
                    }
                ]
            },
            {
                id: ids.adieresis,
                name: 'adieresis',
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: stationLink(),
                        shapes: [{ reference: 'a' }]
                    }
                ]
            },
            {
                id: ids.adieresisSs03,
                name: 'adieresis.ss03',
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: stationLink(),
                        shapes: [{ reference: 'a.ss03' }]
                    }
                ]
            },
            ...fillers
        ];
        const { documentSet, catalog, shards } =
            publishedFontWithoutComponentIndex(glyphs);
        const fetchPassesRecorded = [];
        const result = await hydrateSparseGlyphsToFixedPoint({
            documentSet,
            catalogIds: catalog.map((entry) => entry.glyphId),
            seedIds: [ids.a],
            layoutIds: [ids.ss03],
            catalog,
            fetchGlyphs: async (documentIds) => {
                fetchPassesRecorded.push(documentIds.slice());
                const fetched = new Map();
                for (const documentId of documentIds) {
                    fetched.set(documentId, shards.get(documentId));
                }
                return hydratedShards(fetched);
            }
        });

        expect(result.workingIds.sort()).toEqual([ids.a, ids.ss03].sort());
        expect(result.workingIds).not.toContain(ids.adieresis);
        expect(result.loadedIds).not.toContain('id-fill-0');
        expect(fetchPassesRecorded).toHaveLength(1);
        expect(fetchPassesRecorded[0].sort()).toEqual(
            [glyphDocumentId(ids.a), glyphDocumentId(ids.ss03)].sort()
        );
        expect(
            catalogFromCoreJson(documentSet.assembleFontJson()).glyphCatalog[
                ids.adieresis
            ].componentIds
        ).toBeUndefined();
        documentSet.destroy();
    });

    it('does not rebuild catalog componentIds after a full hydrate', async () => {
        const ids = {
            a: 'id-a',
            adieresis: 'id-adieresis',
            ss03: 'id-a-ss03',
            adieresisSs03: 'id-adieresis-ss03'
        };
        const glyphs = [
            {
                id: ids.a,
                name: 'a',
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: stationLink(),
                        shapes: []
                    }
                ]
            },
            {
                id: ids.ss03,
                name: 'a.ss03',
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: stationLink(),
                        shapes: []
                    }
                ]
            },
            {
                id: ids.adieresis,
                name: 'adieresis',
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: stationLink(),
                        shapes: [{ reference: 'a' }]
                    }
                ]
            },
            {
                id: ids.adieresisSs03,
                name: 'adieresis.ss03',
                layers: [
                    {
                        id: 'layer-1',
                        width: 600,
                        master: stationLink(),
                        shapes: [{ reference: 'a.ss03' }]
                    }
                ]
            }
        ];
        const { documentSet, catalog, shards } =
            publishedFontWithoutComponentIndex(glyphs);
        await hydrateSparseGlyphsToFixedPoint({
            documentSet,
            catalogIds: catalog.map((entry) => entry.glyphId),
            seedIds: catalog.map((entry) => entry.glyphId),
            layoutIds: [],
            catalog,
            fetchGlyphs: async (documentIds) => {
                const fetched = new Map();
                for (const documentId of documentIds) {
                    fetched.set(documentId, shards.get(documentId));
                }
                return hydratedShards(fetched);
            }
        });
        const catalogAfter = catalogFromCoreJson(
            documentSet.assembleFontJson()
        ).glyphCatalog;
        expect(catalogAfter[ids.adieresis].componentIds).toBeUndefined();
        expect(catalogAfter[ids.adieresisSs03].componentIds).toBeUndefined();
        expect(
            readFontDepsIndex(documentSet.depsDoc.getMap('deps')).edges
        ).toEqual({});
        documentSet.destroy();
    });
});

describe('section 2 catalog packets and freshness', () => {
    function twoGlyphFont() {
        return {
            upm: 1000,
            masters: [testStation()],
            glyphs: [
                {
                    name: 'A',
                    codepoints: [65],
                    layers: [
                        {
                            id: 'layer-1',
                            width: 600,
                            master: stationLink(),
                            shapes: [
                                {
                                    reference: 'B',
                                    transform: {
                                        translation: [0, 0],
                                        rotation: 0,
                                        scale: [1, 1],
                                        skew: [0, 0],
                                        order: 'RestOfTheWorld'
                                    }
                                }
                            ]
                        }
                    ]
                },
                {
                    name: 'B',
                    codepoints: [66],
                    layers: [
                        {
                            id: 'layer-1',
                            width: 600,
                            master: stationLink(),
                            shapes: []
                        }
                    ]
                }
            ]
        };
    }

    it('a one-glyph catalog/cmap patch is a sparse core packet', () => {
        const fontJson = twoGlyphFont();
        const bridge = new PatchSyncEngine('catalog-sparse');
        bridge.initFromJson(fontJson);
        bridge.syncCloudOwnedProjection(applyCloudOwnedData(fontJson));
        const baseline = Y.encodeStateVector(bridge.yDoc);
        fontJson.glyphs[0].codepoints = [67];
        bridge.syncCloudOwnedProjection(patchCloudOwnedGlyph(fontJson, 'A'));
        const sparse = Y.encodeStateAsUpdate(bridge.yDoc, baseline);

        const fatFont = twoGlyphFont();
        const fatBridge = new PatchSyncEngine('catalog-fat');
        fatBridge.initFromJson(fatFont);
        fatBridge.syncCloudOwnedProjection(applyCloudOwnedData(fatFont));
        const fatBaseline = Y.encodeStateVector(fatBridge.yDoc);
        fatFont.glyphs[0].codepoints = [67];
        fatFont.glyphs[1].codepoints = [68];
        fatBridge.syncCloudOwnedProjection(applyCloudOwnedData(fatFont));
        const fat = Y.encodeStateAsUpdate(fatBridge.yDoc, fatBaseline);

        expect(sparse.byteLength).toBeGreaterThan(0);
        expect(sparse.byteLength).toBeLessThan(fat.byteLength);
        bridge.destroy();
        fatBridge.destroy();
    });

    it('does not emit a catalog packet when the projection is unchanged', () => {
        const fontJson = twoGlyphFont();
        const bridge = new PatchSyncEngine('catalog-noop');
        bridge.initFromJson(fontJson);
        const owned = applyCloudOwnedData(fontJson);
        bridge.syncCloudOwnedProjection(owned);
        const batches = [];
        const original = bridge._queueOrCommitOperations.bind(bridge);
        bridge._queueOrCommitOperations = (operations, label) => {
            batches.push(operations);
            return original(operations, label);
        };
        const baseline = Y.encodeStateVector(bridge.yDoc);
        bridge.syncCloudOwnedProjection(applyCloudOwnedData(fontJson));
        const update = Y.encodeStateAsUpdate(bridge.yDoc, baseline);
        expect(batches).toEqual([]);
        expect(update.byteLength).toBeLessThanOrEqual(2);
        bridge.destroy();
    });

    it('projects a glyph rename as one catalog entry', () => {
        const fontJson = twoGlyphFont();
        const bridge = new PatchSyncEngine('catalog-rename');
        bridge.initFromJson(fontJson);
        bridge.syncCloudOwnedProjection(applyCloudOwnedData(fontJson));
        fontJson.glyphs[0].name = 'A.renamed';
        const batches = [];
        const original = bridge._queueOrCommitOperations.bind(bridge);
        bridge._queueOrCommitOperations = (operations, label) => {
            batches.push(operations);
            return original(operations, label);
        };
        bridge.syncCloudOwnedProjection(
            patchCloudOwnedGlyph(fontJson, 'A.renamed')
        );
        const catalogSets = batches
            .flat()
            .filter(
                (operation) =>
                    operation.op === 'set' &&
                    operation.path[0] === CORE_GLYPH_CATALOG_KEY
            );
        expect(catalogSets).toHaveLength(1);
        expect(catalogSets[0].newValue.name).toBe('A.renamed');
        expect(catalogSets[0].path[1]).toBe(fontJson.glyphs[0].id);
        bridge.destroy();
    });

    it('tombstones one glyph without rewriting the rest of a large catalog', () => {
        const glyphs = [];
        for (let index = 0; index < 400; index += 1) {
            glyphs.push({
                name: `g${index}`,
                codepoints: [index + 32],
                layers: [
                    {
                        id: `layer-${index}`,
                        width: 600,
                        master: stationLink(),
                        shapes: []
                    }
                ]
            });
        }
        glyphs[10].layers[0].shapes.push({
            reference: 'g0',
            transform: {
                translation: [0, 0],
                rotation: 0,
                scale: [1, 1],
                skew: [0, 0],
                order: 'RestOfTheWorld'
            }
        });
        const fontJson = { upm: 1000, masters: [testStation()], glyphs };
        const bridge = new PatchSyncEngine('catalog-large-delete');
        bridge.initFromJson(fontJson);
        bridge.syncCloudOwnedProjection(applyCloudOwnedData(fontJson));
        const removed = fontJson.glyphs.pop();
        const batches = [];
        const original = bridge._queueOrCommitOperations.bind(bridge);
        bridge._queueOrCommitOperations = (operations, label) => {
            batches.push(operations);
            return original(operations, label);
        };
        const baseline = Y.encodeStateVector(bridge.yDoc);
        bridge.syncCloudOwnedProjection(
            applyCloudOwnedData(fontJson, {
                deletedGlyphIds: [removed.id]
            })
        );
        const update = Y.encodeStateAsUpdate(bridge.yDoc, baseline);
        const operations = batches.flat();
        expect(operations.map((operation) => operation.path)).toEqual([
            [CORE_GLYPH_CATALOG_KEY, removed.id]
        ]);
        expect(update.byteLength).toBeLessThan(20000);
        bridge.destroy();
    });

    it('treats an empty codepoint list like a missing one', () => {
        const fontJson = {
            upm: 1000,
            masters: [testStation()],
            glyphs: [
                {
                    name: 'A',
                    codepoints: [],
                    layers: [
                        {
                            id: 'layer-a',
                            width: 600,
                            master: stationLink(),
                            shapes: []
                        }
                    ]
                }
            ]
        };
        const bridge = new PatchSyncEngine('catalog-empty-cps');
        bridge.initFromJson(fontJson);
        bridge.syncCloudOwnedProjection(applyCloudOwnedData(fontJson));
        const batches = [];
        bridge._queueOrCommitOperations = (operations) => {
            batches.push(operations);
        };
        bridge.syncCloudOwnedProjection(applyCloudOwnedData(fontJson));
        expect(batches).toEqual([]);
        bridge.destroy();
    });

    it('tombstones a deleted glyph without rewriting an unchanged neighbor', () => {
        const fontJson = {
            upm: 1000,
            masters: [testStation()],
            glyphs: [
                {
                    name: 'base',
                    codepoints: [66],
                    layers: [
                        {
                            id: 'layer-base',
                            width: 600,
                            master: stationLink(),
                            shapes: []
                        }
                    ]
                },
                {
                    name: 'accent',
                    codepoints: [67],
                    layers: [
                        {
                            id: 'layer-accent',
                            width: 600,
                            master: stationLink(),
                            shapes: [{ reference: 'base' }]
                        }
                    ]
                },
                {
                    name: 'other',
                    codepoints: [68],
                    layers: [
                        {
                            id: 'layer-other',
                            width: 600,
                            master: stationLink(),
                            shapes: []
                        }
                    ]
                }
            ]
        };
        const bridge = new PatchSyncEngine('catalog-tombstone-only');
        bridge.initFromJson(fontJson);
        bridge.syncCloudOwnedProjection(applyCloudOwnedData(fontJson));
        const removed = fontJson.glyphs.shift();
        const batches = [];
        const original = bridge._queueOrCommitOperations.bind(bridge);
        bridge._queueOrCommitOperations = (operations, label) => {
            batches.push(operations);
            return original(operations, label);
        };
        const baseline = Y.encodeStateVector(bridge.yDoc);
        bridge.syncCloudOwnedProjection(
            tombstoneCloudOwnedGlyphs(fontJson, [removed.id])
        );
        const update = Y.encodeStateAsUpdate(bridge.yDoc, baseline);
        const paths = batches.flat().map((operation) => operation.path);
        expect(paths).toEqual([
            [CORE_GLYPH_CATALOG_KEY, removed.id],
            [CORE_GLYPH_CATALOG_KEY, fontJson.glyphs[0].id],
            [CORE_CODEPOINT_INDEX_KEY, '66']
        ]);
        expect(update.byteLength).toBeLessThan(20000);
        bridge.destroy();
    });

    it('commits glyph body, then deps, and writes no revision to font-core', () => {
        const fontJson = twoGlyphFont();
        const bridge = new PatchSyncEngine('freshness-order');
        bridge.initFromJson(fontJson);
        applyCloudOwnedData(fontJson);
        bridge.syncCloudOwnedProjection(
            fontJson[CORE_GLYPH_CATALOG_KEY]
                ? {
                      glyphCatalog: fontJson[CORE_GLYPH_CATALOG_KEY],
                      codepointIndex: fontJson[CORE_CODEPOINT_INDEX_KEY]
                  }
                : applyCloudOwnedData(fontJson)
        );
        bridge.syncFontDepsFromFontJson(fontJson);
        const glyphId = fontJson.glyphs[0].id;
        const order = [];
        const glyphDoc = bridge.getDocumentInstance(`glyph:${glyphId}`);
        glyphDoc.on('update', () => {
            if (order[order.length - 1] !== 'glyph') {
                order.push('glyph');
            }
        });
        bridge.depsDoc.on('update', () => {
            if (order[order.length - 1] !== 'deps') {
                order.push('deps');
            }
        });
        const coreBefore = bridge.encodeBridgeState();
        bridge.onCommittedChange((_entries, context) => {
            if (!context.documentId.startsWith('glyph:')) {
                return;
            }
            bridge.syncFontDepsFromFontJson(fontJson, ['A']);
        });

        fontJson.glyphs[0].layers[0].shapes[0].reference = 'A';
        bridge.recordChange(
            ['glyphs', 'A', 'layers', 'layer-1', 'shapes', 0],
            'reference',
            'B',
            'A'
        );

        const glyphIndex = order.indexOf('glyph');
        const depsIndex = order.indexOf('deps');
        expect(glyphIndex).toBeGreaterThanOrEqual(0);
        expect(depsIndex).toBeGreaterThan(glyphIndex);
        // The revision goes to font-core's feed through the glyph room.
        expect(bridge.encodeBridgeState()).toEqual(coreBefore);
        expect(
            bridge
                .listGlyphRevisionTokens()
                .some((token) => token.glyphId === glyphId)
        ).toBe(true);
        bridge.destroy();
    });

    it('keeps an ordered glyph when its shard is not loaded', () => {
        const fontJson = twoGlyphFont();
        const bridge = new PatchSyncEngine('keep-without-body');
        bridge.initFromJson(fontJson);
        const glyphId = bridge.getDocView().glyphs[0].id;
        const shard = bridge._glyphShards.get(glyphId);
        if (shard?.kind === 'live') {
            shard.doc.destroy();
        }
        bridge._glyphShards.delete(glyphId);
        bridge._syncAllGlyphsFromYDoc();
        expect(bridge.getDocView().glyphs.map((glyph) => glyph.name)).toEqual([
            'A',
            'B'
        ]);
        bridge.destroy();
    });

    it('drops a glyph a sparse unload removed', () => {
        const fontJson = twoGlyphFont();
        const bridge = new PatchSyncEngine('unload-drop');
        bridge.initFromJson(fontJson);
        const glyphId = bridge.getDocView().glyphs[0].id;
        const unloaded = bridge.unloadCleanGlyphDocuments(
            [bridge.getDocView().glyphs[1].id],
            { ignorePeers: true }
        );
        expect(unloaded).toContain(glyphId);
        expect(bridge.getDocView().glyphs.map((glyph) => glyph.name)).toEqual([
            'B'
        ]);
        bridge.destroy();
    });

    it('drops a glyph removed from glyph order once its shard is emptied while preserving live shards per PM-174', () => {
        const fontJson = twoGlyphFont();
        const bridge = new PatchSyncEngine('order-drop');
        bridge.initFromJson(fontJson);
        const glyphIdA = bridge.getDocView().glyphs[0].id;
        const order = bridge.fontMap.get('glyphOrder');
        const index = order.toArray().indexOf('A');
        order.delete(index, 1);
        // PM-174: a live non-tombstoned resident shard omitted from glyphOrder
        // stays preserved until its shard is emptied or tombstoned.
        bridge._syncAllGlyphsFromYDoc();
        expect(bridge.getDocView().glyphs.map((glyph) => glyph.name)).toEqual([
            'B',
            'A'
        ]);
        const shardA = bridge._glyphShards.get(glyphIdA);
        if (shardA?.kind === 'live') {
            shardA.doc.getMap('glyph').clear();
        }
        bridge._syncAllGlyphsFromYDoc();
        expect(bridge.getDocView().glyphs.map((glyph) => glyph.name)).toEqual([
            'B'
        ]);
        bridge.destroy();
    });

    it('follows a glyph order rename onto the glyph that is still stored under the old name', () => {
        const fontJson = twoGlyphFont();
        const bridge = new PatchSyncEngine('order-rename');
        bridge.initFromJson(fontJson);
        const glyphId = bridge.getDocView().glyphs[0].id;
        const order = bridge.fontMap.get('glyphOrder');
        const index = order.toArray().indexOf('A');
        order.delete(index, 1);
        order.insert(index, ['ARenamed']);
        bridge._reconcileGlyphDocsAfterRemoteEntries([
            {
                op: 'set',
                path: 'glyphOrder',
                oldValue: ['A', 'B'],
                newValue: ['ARenamed', 'B']
            }
        ]);
        bridge._syncAllGlyphsFromYDoc();
        expect(bridge._glyphIdByName.get('ARenamed')).toBe(glyphId);
        expect(bridge.getDocView().glyphs.map((glyph) => glyph.name)).toEqual([
            'ARenamed',
            'B'
        ]);
        bridge.destroy();
    });

    it('follows a glyph order rename from collaboration replay values', () => {
        const fontJson = twoGlyphFont();
        const bridge = new PatchSyncEngine('order-rename-replay');
        bridge.initFromJson(fontJson);
        const glyphId = bridge.getDocView().glyphs[0].id;
        const order = bridge.fontMap.get('glyphOrder');
        const index = order.toArray().indexOf('A');
        order.delete(index, 1);
        order.insert(index, ['ARenamed']);
        bridge._reconcileGlyphDocsAfterRemoteEntries([
            {
                op: 'set',
                path: 'glyphOrder',
                oldValue: undefined,
                newValue: undefined,
                replayOldValue: ['A', 'B'],
                replayNewValue: ['ARenamed', 'B']
            }
        ]);
        bridge._syncAllGlyphsFromYDoc();
        expect(bridge._glyphIdByName.get('ARenamed')).toBe(glyphId);
        expect(bridge.getDocView().glyphs.map((glyph) => glyph.name)).toEqual([
            'ARenamed',
            'B'
        ]);
        bridge.destroy();
    });

    it('keeps a glyph added in an open transaction when glyph order has not caught up', () => {
        const fontJson = twoGlyphFont();
        const bridge = new PatchSyncEngine('pending-add');
        bridge.initFromJson(fontJson);
        const liveDoc = bridge.getDocView();
        liveDoc.glyphs.push({
            name: 'C',
            id: 'id-c',
            codepoints: [67],
            layers: []
        });
        bridge.beginTransaction('add C', null, {
            compileChangeSource: 'test-sync',
            compileEditType: null
        });
        bridge.recordAdd(['glyphs', 'C'], liveDoc.glyphs[2]);
        bridge._syncAllGlyphsFromYDoc();
        expect(bridge.getDocView().glyphs.map((glyph) => glyph.name)).toEqual([
            'A',
            'B',
            'C'
        ]);
        bridge.destroy();
    });

    it('does not bind a removed glyph onto a different order name', () => {
        const fontJson = twoGlyphFont();
        const bridge = new PatchSyncEngine('order-pair');
        bridge.initFromJson(fontJson);
        const removedId = bridge.getDocView().glyphs[1].id;
        const order = bridge.fontMap.get('glyphOrder');
        order.delete(0, 2);
        order.insert(0, ['C', 'A']);
        bridge._syncGlyphNameIndexToOrder();
        expect(bridge._glyphIdByName.get('C')).toBeUndefined();
        expect(bridge._glyphNameById.get(removedId)).not.toBe('C');
        bridge.destroy();
    });

    it('follows glyphRenames after the order name has already moved', () => {
        const fontJson = twoGlyphFont();
        const bridge = new PatchSyncEngine('order-glyph-renames');
        bridge.initFromJson(fontJson);
        const glyphId = bridge.getDocView().glyphs[0].id;
        const order = bridge.fontMap.get('glyphOrder');
        const index = order.toArray().indexOf('A');
        order.delete(index, 1);
        order.insert(index, ['ARenamed']);
        bridge._syncGlyphNameIndexToOrder();
        bridge._applyGlyphNameRemapsFromEntries(
            [
                {
                    op: 'set',
                    path: 'glyphs.A.name',
                    glyphRenames: [{ oldName: 'A', newName: 'ARenamed' }]
                }
            ],
            'redo'
        );
        bridge._syncAllGlyphsFromYDoc();
        expect(bridge._glyphIdByName.get('ARenamed')).toBe(glyphId);
        expect(bridge.getDocView().glyphs.map((glyph) => glyph.name)).toEqual([
            'ARenamed',
            'B'
        ]);
        bridge.destroy();
    });
});

describe('catalog tombstones and published hydrate pair', () => {
    const {
        liveCatalogGlyphIds,
        listOverviewGlyphRecords,
        isCatalogTombstone
    } = require('../js/filesystem-plugins/cloud-glyph-catalog');
    // Published-pair / migration helpers removed in Phase 2.

    it('keeps a generation tombstone only when deletion is explicit', () => {
        const fontJson = {
            glyphs: [
                { name: 'A', id: 'id-a', codepoints: [65], layers: [] },
                { name: 'B', id: 'id-b', codepoints: [66], layers: [] }
            ]
        };
        applyCloudOwnedData(fontJson);
        fontJson.glyphs = [fontJson.glyphs[0]];
        const sparse = applyCloudOwnedData(fontJson);
        expect(sparse.glyphCatalog['id-b'].deleted).not.toBe(true);
        expect(liveCatalogGlyphIds(sparse.glyphCatalog)).toEqual([
            'id-a',
            'id-b'
        ]);

        const owned = applyCloudOwnedData(fontJson, {
            deletedGlyphIds: ['id-b']
        });
        expect(owned.glyphCatalog['id-b'].deleted).toBe(true);
        expect(owned.glyphCatalog['id-b'].generation).toBe(1);
        expect(liveCatalogGlyphIds(owned.glyphCatalog)).toEqual(['id-a']);
        expect(isCatalogTombstone(owned.glyphCatalog, 'id-b')).toBe(true);
    });

    it('does not tombstone a live catalog glyph a single-glyph patch cannot see yet', () => {
        const fontJson = {
            glyphs: [{ name: 'a', id: 'id-a', codepoints: [97], layers: [] }],
            [CORE_GLYPH_CATALOG_KEY]: {
                'id-a': {
                    glyphId: 'id-a',
                    name: 'a',
                    codepoints: [97],
                    latestGlyphRevision: '0',
                    exported: true,
                    deleted: false,
                    generation: 0
                },
                'id-new': {
                    glyphId: 'id-new',
                    name: 'newcomp',
                    codepoints: [],
                    latestGlyphRevision: '0',
                    exported: true,
                    deleted: false,
                    generation: 0
                }
            }
        };
        const owned = patchCloudOwnedGlyph(fontJson, 'newcomp');
        expect(owned.glyphCatalog['id-new'].deleted).not.toBe(true);
        expect(owned.glyphCatalog['id-new'].generation).toBe(0);
    });

    it('fails closed when seed catalog bodies are missing', () => {
        const {
            incompleteCloudSeedReason
        } = require('../js/filesystem-plugins/cloud-glyph-catalog');
        const fontJson = {
            glyphs: [{ name: 'A', id: 'id-a', codepoints: [65], layers: [] }],
            [CORE_GLYPH_CATALOG_KEY]: {
                'id-a': { glyphId: 'id-a', name: 'A', deleted: false },
                'id-b': { glyphId: 'id-b', name: 'B', deleted: false }
            }
        };
        expect(incompleteCloudSeedReason(fontJson)).toMatch(/not loaded/);
    });

    it('lists catalog glyphs for overview even when Font.glyphs is empty', () => {
        const records = listOverviewGlyphRecords({
            fontJson: {
                glyphOrder: ['b', 'a'],
                [CORE_GLYPH_CATALOG_KEY]: {
                    'id-a': {
                        glyphId: 'id-a',
                        name: 'a',
                        codepoints: [97],
                        deleted: false
                    },
                    'id-b': {
                        glyphId: 'id-b',
                        name: 'b',
                        codepoints: [98],
                        deleted: false
                    },
                    'id-gone': {
                        glyphId: 'id-gone',
                        name: 'gone',
                        deleted: true
                    }
                }
            },
            hydratedGlyphs: []
        });
        expect(records.map((entry) => entry.name)).toEqual(['b', 'a']);
        expect(records.every((entry) => entry.hydrated === false)).toBe(true);
        expect(records[1].codepoints).toEqual([97]);
    });

    it('indexes catalog codepoints by glyph name when Font.glyphs is empty', () => {
        const {
            catalogCodepointsByGlyphName
        } = require('../js/filesystem-plugins/cloud-glyph-catalog');
        const byName = catalogCodepointsByGlyphName({
            [CORE_GLYPH_CATALOG_KEY]: {
                'id-a': {
                    glyphId: 'id-a',
                    name: 'a',
                    codepoints: [97],
                    deleted: false
                },
                'id-gone': {
                    glyphId: 'id-gone',
                    name: 'gone',
                    codepoints: [103],
                    deleted: true
                }
            }
        });
        expect(byName.get('a')).toEqual([97]);
        expect(byName.has('gone')).toBe(false);
    });

    it('joins AFDKO prefixes and features for layout close', () => {
        expect(
            afdkoFeatureCodeFromFontJson({
                features: {
                    classes: { letters: { code: 'a b' } },
                    prefixes: {
                        anonymous: { code: 'lookup x { } x;' },
                        Lookups: { code: 'lookup y { } y;' }
                    },
                    features: [
                        ['aalt', { code: 'feature locl;\nfeature isol;' }],
                        ['liga', { code: 'sub a by a.alt;' }]
                    ]
                }
            })
        ).toBe(
            [
                '@letters = [a b];',
                'lookup x { } x;',
                '# Prefix: Lookups',
                'lookup y { } y;',
                'feature aalt {',
                'feature locl;',
                'feature isol;',
                '} aalt;',
                'feature liga {',
                'sub a by a.alt;',
                '} liga;',
                ''
            ].join('\n')
        );
    });
});

describe('sparse hydration integrity regressions', () => {
    it('resolves named glyph tokens with the same seed parser used by open and hydration', () => {
        const fontJson = {
            glyphs: [
                { id: 'id-a', name: 'a', codepoints: [97], layers: [] },
                { id: 'id-ornament', name: 'ornament', layers: [] }
            ]
        };
        applyCloudOwnedData(fontJson);

        expect(seedGlyphIdsFromText(fontJson, '/ornament')).toEqual([
            'id-ornament'
        ]);
        expect(seedGlyphIdsFromText(fontJson, '//a')).toEqual(['id-a']);
    });

    it('preserves both edge semantics when catalog components supplement deps', () => {
        const partition = computeSparseHydrationPartition({
            seedIds: ['id-alt'],
            edges: {
                'id-alt': { 'id-stem': 'both' }
            },
            catalog: [
                {
                    glyphId: 'id-alt',
                    name: 'a.alt',
                    componentIds: ['id-stem']
                },
                { glyphId: 'id-stem', name: 'stem' }
            ]
        });

        expect(partition.workingIds).toEqual(['id-alt']);
        expect(partition.hiddenIds).toEqual(['id-stem']);
    });

    it('closes hidden metrics support over component prerequisites', () => {
        const partition = computeSparseHydrationPartition({
            seedIds: ['id-a'],
            edges: {
                'id-a': { 'id-n': 'metrics-key' },
                'id-n': { 'id-stem': 'component' }
            },
            catalog: [
                { glyphId: 'id-a', name: 'a' },
                { glyphId: 'id-n', name: 'n' },
                { glyphId: 'id-stem', name: 'stem' }
            ]
        });

        expect(partition.workingIds).toEqual(['id-a']);
        expect(partition.hiddenIds).toEqual(
            expect.arrayContaining(['id-n', 'id-stem'])
        );
    });

    it('recognizes dependency-bearing structural snapshots', () => {
        expect(depsNeedUpdate(['glyphs', 'id-a'])).toBe(true);
        expect(depsNeedUpdate(['glyphs', 'id-a', 'layers', 'L1'])).toBe(true);
        expect(
            depsNeedUpdate(['glyphs', 'id-a', 'layers', 'L1', 'shapes'])
        ).toBe(true);
        expect(
            depsNeedUpdate(['glyphs', 'id-a', 'layers', 'L1', 'paths'])
        ).toBe(false);
    });

    it('certifies an empty but complete catalog dependency projection', () => {
        const documentSet = new CloudDocumentSet();
        documentSet.initFromFontJson({ glyphs: [] });

        expect(
            writeCompleteFontDepsIfLoaded(
                documentSet.depsDoc.getMap('deps'),
                documentSet.assembleFontJson()
            )
        ).toBe(true);
        documentSet.destroy();
    });

    it('typing another letter reverse-closes that letter’s composites', () => {
        const catalog = [
            { glyphId: 'id-a', name: 'a' },
            { glyphId: 'id-adi', name: 'adieresis' },
            { glyphId: 'id-amark', name: 'dieresiscomb' },
            { glyphId: 'id-o', name: 'o' },
            { glyphId: 'id-odi', name: 'odieresis' },
            { glyphId: 'id-omark', name: 'dieresiscomb.case' }
        ];
        const catalogIds = catalog.map((entry) => entry.glyphId);
        const edges = {
            'id-adi': { 'id-a': 'component', 'id-amark': 'component' },
            'id-odi': { 'id-o': 'component', 'id-omark': 'component' }
        };
        const opened = planSparseHydration({
            seedIds: ['id-a'],
            catalogIds,
            edges,
            catalog
        });
        expect(opened.loadIds).toEqual(
            expect.arrayContaining(['id-a', 'id-adi', 'id-amark'])
        );
        expect(opened.loadIds).not.toContain('id-odi');

        const typed = planSparseHydration({
            seedIds: ['id-a', 'id-o'],
            previousWorkingIds: opened.workingIds,
            catalogIds,
            loadedIds: opened.loadIds,
            edges,
            catalog
        });
        expect(typed.loadIds).toEqual(
            expect.arrayContaining(['id-o', 'id-odi', 'id-omark', 'id-adi'])
        );
        expect(typed.missingIds).toEqual(
            expect.arrayContaining(['id-o', 'id-odi', 'id-omark'])
        );
        expect(typed.missingIds).not.toContain('id-adi');
    });

    it('reuses catalog name indexes for the same generation key', () => {
        const catalog = [
            { glyphId: 'id-a', name: 'a', generation: 3 },
            { glyphId: 'id-b', name: 'b', generation: 3 }
        ];
        const first = catalogNameIndexFromEntries(catalog);
        const second = catalogNameIndexFromEntries(catalog);
        expect(second).toBe(first);
        expect(first.idByName.get('a')).toBe('id-a');
    });

    it('caps previous working ids to the sparse residency budget', () => {
        expect(
            trimPreviousWorkingIds({
                previousWorkingIds: ['old-1', 'old-2', 'seed'],
                requiredIds: ['seed'],
                budget: 2
            })
        ).toEqual(['old-2']);
    });

    it('auto-sparses large catalogs and exact-encodes near the size gate', () => {
        expect(shouldAutoSparseHydrate(9999)).toBe(false);
        expect(shouldAutoSparseHydrate(10000)).toBe(true);
        expect(shouldExactEncodeAssetSize(89, 100, 100)).toBe(false);
        expect(shouldExactEncodeAssetSize(90, 100, 100)).toBe(true);
    });

    it('runs shard work with bounded concurrency', async () => {
        let inFlight = 0;
        let peak = 0;
        const started = [];
        await mapPool([1, 2, 3, 4, 5], 2, async (value) => {
            inFlight += 1;
            peak = Math.max(peak, inFlight);
            started.push(value);
            await Promise.resolve();
            inFlight -= 1;
            return value;
        });
        expect(peak).toBe(2);
        expect(started).toEqual([1, 2, 3, 4, 5]);
    });

    it('marks preview-only when required glyphs exceed the residency budget', () => {
        const budgeted = applySparseResidencyBudget({
            requiredIds: ['a', 'b', 'c'],
            extraIds: ['old'],
            glyphBudget: 2
        });
        expect(budgeted.previewOnly).toBe(true);
        expect(budgeted.keepExtraIds).toEqual([]);
        expect(() =>
            assertHydrateBatchBudget({ requestCount: 8001, byteLength: 1 })
        ).toThrow(/request cap/);
        expect(() =>
            assertHydrateBatchBudget({
                requestCount: 1,
                byteLength: 48 * 1024 * 1024 + 1
            })
        ).toThrow(/byte cap/);
    });

    it('re-indexes and materializes both glyphs when a remote cyclic rename arrives before catalog updates (CT-301)', () => {
        const fontJson = {
            upm: 1000,
            masters: [{ id: 'layer-1', name: 'Regular', location: {} }],
            glyphs: [
                {
                    name: 'fuzz.swapA',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 410,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'fuzz.swapB',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 620,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ]
        };
        applyCloudOwnedData(fontJson);
        const bridge = new PatchSyncEngine('ct-301');
        bridge.initFromJson(fontJson);
        bridge.syncCloudOwnedProjection(catalogFromCoreJson(fontJson));
        const idA = fontJson.glyphs.find((g) => g.name === 'fuzz.swapA').id;
        const idB = fontJson.glyphs.find((g) => g.name === 'fuzz.swapB').id;

        // Build remote updates from a peer doc where idA -> fuzz.swapB and idB -> fuzz.swapA.
        const peerDocA = new Y.Doc();
        Y.applyUpdate(peerDocA, bridge.encodeDocumentState(`glyph:${idA}`));
        const beforeA = Y.encodeStateVector(peerDocA);
        peerDocA.transact(() => {
            peerDocA.getMap('glyph').set('name', 'fuzz.swapB');
        });
        const deltaA = Y.encodeStateAsUpdate(peerDocA, beforeA);

        const peerDocB = new Y.Doc();
        Y.applyUpdate(peerDocB, bridge.encodeDocumentState(`glyph:${idB}`));
        const beforeB = Y.encodeStateVector(peerDocB);
        peerDocB.transact(() => {
            peerDocB.getMap('glyph').set('name', 'fuzz.swapA');
        });
        const deltaB = Y.encodeStateAsUpdate(peerDocB, beforeB);

        // Apply idA's rename FIRST while idB still holds 'fuzz.swapB' and
        // catalog still has the pre-swap names, then apply idB's rename.
        bridge.applyDocumentCheckpoint(`glyph:${idA}`, deltaA);
        bridge.applyDocumentCheckpoint(`glyph:${idB}`, deltaB);

        expect(bridge.glyphDocumentIdForName('fuzz.swapB')).toBe(
            `glyph:${idA}`
        );
        expect(bridge.glyphDocumentIdForName('fuzz.swapA')).toBe(
            `glyph:${idB}`
        );
        expect(
            bridge.getDocView().glyphs.find((g) => g.name === 'fuzz.swapB')
                ?.layers?.[0]?.width
        ).toBe(410);
        expect(
            bridge.getDocView().glyphs.find((g) => g.name === 'fuzz.swapA')
                ?.layers?.[0]?.width
        ).toBe(620);

        peerDocA.destroy();
        peerDocB.destroy();
        bridge.destroy();
    });

    it('clears stale _glyphNameById entry for evicted dormant holder during catalog aliasing (P2)', () => {
        const fontJson = {
            upm: 1000,
            masters: [{ id: 'layer-1', name: 'Regular', location: {} }],
            glyphs: [
                {
                    name: 'sharedGlyph',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 400,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'replacementGlyph',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 600,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ]
        };
        applyCloudOwnedData(fontJson);
        const bridge = new PatchSyncEngine('p2-dormant-eviction');
        bridge.initFromJson(fontJson);
        const oldId = fontJson.glyphs.find((g) => g.name === 'sharedGlyph').id;
        const newId = fontJson.glyphs.find(
            (g) => g.name === 'replacementGlyph'
        ).id;

        // Tombstone oldId in the catalog and assign 'sharedGlyph' to newId.
        const catalog = catalogFromCoreJson(fontJson);
        catalog.glyphCatalog[oldId] = {
            ...catalog.glyphCatalog[oldId],
            deleted: true
        };
        catalog.glyphCatalog[newId] = {
            ...catalog.glyphCatalog[newId],
            name: 'sharedGlyph'
        };
        bridge.syncCloudOwnedProjection(catalog);

        // Simulate dormant holder state: oldId is no longer live (unloaded)
        // but still sits in both name index maps, while newId is held under
        // its fallback id name awaiting catalog aliasing.
        bridge.unloadCleanGlyphDocuments(new Set([newId]));
        bridge._glyphIdByName.set('sharedGlyph', oldId);
        bridge._glyphNameById.set(oldId, 'sharedGlyph');
        bridge._glyphNameById.set(newId, newId);

        const aliased = bridge._aliasResidentGlyphNamesFromCatalog();

        expect(aliased).toContain('sharedGlyph');
        expect(bridge._glyphIdByName.get('sharedGlyph')).toBe(newId);
        expect(bridge._glyphNameById.get(newId)).toBe('sharedGlyph');
        expect(bridge._glyphNameById.get(oldId)).toBeUndefined();

        bridge.destroy();
    });

    it('revisits an evicted dormant shard that preceded its replacement in glyphCatalog (P2)', () => {
        const fontJson = {
            upm: 1000,
            masters: [{ id: 'layer-1', name: 'Regular', location: {} }],
            glyphs: [
                {
                    name: 'A',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 400,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'B',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 600,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ]
        };
        applyCloudOwnedData(fontJson);
        const bridge = new PatchSyncEngine('p2-dormant-revisit');
        bridge.initFromJson(fontJson);
        const idA = fontJson.glyphs.find((g) => g.name === 'A').id;
        const idB = fontJson.glyphs.find((g) => g.name === 'B').id;

        // Ensure idA precedes idB in glyphCatalog, with catalog names swapped:
        // idA -> 'B', idB -> 'A'.
        const catalog = catalogFromCoreJson(fontJson);
        catalog.glyphCatalog = {
            [idA]: { ...catalog.glyphCatalog[idA], name: 'B' },
            [idB]: { ...catalog.glyphCatalog[idB], name: 'A' }
        };
        bridge.syncCloudOwnedProjection(catalog);

        // Park idA as a dormant shard still indexed under its stale name 'A',
        // while idB is held and unindexed.
        expect(bridge._parkGlyphDoc(idA)).toBe(true);
        bridge._glyphIdByName.set('A', idA);
        bridge._glyphNameById.set(idA, 'A');
        bridge._glyphIdByName.delete('B');
        bridge._glyphNameById.delete(idB);

        const aliased = bridge._aliasResidentGlyphNamesFromCatalog();

        expect(aliased).toEqual(expect.arrayContaining(['A', 'B']));
        expect(aliased).toHaveLength(2);
        expect(bridge._glyphIdByName.get('A')).toBe(idB);
        expect(bridge._glyphNameById.get(idB)).toBe('A');
        expect(bridge._glyphIdByName.get('B')).toBe(idA);
        expect(bridge._glyphNameById.get(idA)).toBe('B');

        bridge.destroy();
    });

    it('does not double-swap _glyphIdByName when font-core glyphRenames arrives after cyclic rename shards (CT-310)', () => {
        const fontJson = {
            upm: 1000,
            masters: [{ id: 'layer-1', name: 'Regular', location: {} }],
            glyphs: [
                {
                    name: 'fuzz.swapA',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 410,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'fuzz.swapB',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 620,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ]
        };
        applyCloudOwnedData(fontJson);
        const bridge = new PatchSyncEngine('ct-310');
        bridge.initFromJson(fontJson);
        bridge.syncCloudOwnedProjection(catalogFromCoreJson(fontJson));
        const idA = fontJson.glyphs.find((g) => g.name === 'fuzz.swapA').id;
        const idB = fontJson.glyphs.find((g) => g.name === 'fuzz.swapB').id;

        // 1. Both glyph shards arrive BEFORE font-core (out-of-order HTTP /live).
        const peerDocA = new Y.Doc();
        Y.applyUpdate(peerDocA, bridge.encodeDocumentState(`glyph:${idA}`));
        const beforeA = Y.encodeStateVector(peerDocA);
        peerDocA.transact(() => {
            peerDocA.getMap('glyph').set('name', 'fuzz.swapB');
        });
        const deltaA = Y.encodeStateAsUpdate(peerDocA, beforeA);

        const peerDocB = new Y.Doc();
        Y.applyUpdate(peerDocB, bridge.encodeDocumentState(`glyph:${idB}`));
        const beforeB = Y.encodeStateVector(peerDocB);
        peerDocB.transact(() => {
            peerDocB.getMap('glyph').set('name', 'fuzz.swapA');
        });
        const deltaB = Y.encodeStateAsUpdate(peerDocB, beforeB);

        bridge.applyDocumentCheckpoint(`glyph:${idA}`, deltaA);
        bridge.applyDocumentCheckpoint(`glyph:${idB}`, deltaB);
        expect(bridge.glyphDocumentIdForName('fuzz.swapB')).toBe(
            `glyph:${idA}`
        );
        expect(bridge.glyphDocumentIdForName('fuzz.swapA')).toBe(
            `glyph:${idB}`
        );

        // 2. Late remote font-core update arrives carrying the cyclic glyphRenames.
        bridge._applyGlyphNameRemapsFromEntries(
            [
                {
                    glyphRenames: [
                        { oldName: 'fuzz.swapA', newName: 'fuzz.swapB' },
                        { oldName: 'fuzz.swapB', newName: 'fuzz.swapA' }
                    ]
                }
            ],
            'redo',
            { skipLandedShardRenames: true }
        );

        // Must stay mapped to the authoritative post-swap shards (no double-swap).
        expect(bridge.glyphDocumentIdForName('fuzz.swapB')).toBe(
            `glyph:${idA}`
        );
        expect(bridge.glyphDocumentIdForName('fuzz.swapA')).toBe(
            `glyph:${idB}`
        );

        // 3. Subsequent local undo MUST still apply the inverse permutation.
        bridge._applyGlyphNameRemapsFromEntries(
            [
                {
                    glyphRenames: [
                        { oldName: 'fuzz.swapA', newName: 'fuzz.swapB' },
                        { oldName: 'fuzz.swapB', newName: 'fuzz.swapA' }
                    ]
                }
            ],
            'undo'
        );
        expect(bridge.glyphDocumentIdForName('fuzz.swapA')).toBe(
            `glyph:${idA}`
        );
        expect(bridge.glyphDocumentIdForName('fuzz.swapB')).toBe(
            `glyph:${idB}`
        );

        peerDocA.destroy();
        peerDocB.destroy();
        bridge.destroy();
    });

    it('preserves cyclic rename mapping when catalog:* arrives before glyph shards and font-core (Cycle 106 P1 #1)', () => {
        const fontJson = {
            upm: 1000,
            masters: [{ id: 'layer-1', name: 'Regular', location: {} }],
            glyphs: [
                {
                    name: 'fuzz.swapA',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 410,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'fuzz.swapB',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 620,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ]
        };
        applyCloudOwnedData(fontJson);
        const bridge = new PatchSyncEngine('cycle-106-p1-1');
        bridge.initFromJson(fontJson);
        bridge.syncCloudOwnedProjection(catalogFromCoreJson(fontJson));
        const idA = fontJson.glyphs.find((g) => g.name === 'fuzz.swapA').id;
        const idB = fontJson.glyphs.find((g) => g.name === 'fuzz.swapB').id;

        // Build remote shard updates: idA -> fuzz.swapB, idB -> fuzz.swapA.
        const peerDocA = new Y.Doc();
        Y.applyUpdate(peerDocA, bridge.encodeDocumentState(`glyph:${idA}`));
        const beforeA = Y.encodeStateVector(peerDocA);
        peerDocA.transact(() => {
            peerDocA.getMap('glyph').set('name', 'fuzz.swapB');
        });
        const deltaA = Y.encodeStateAsUpdate(peerDocA, beforeA);

        const peerDocB = new Y.Doc();
        Y.applyUpdate(peerDocB, bridge.encodeDocumentState(`glyph:${idB}`));
        const beforeB = Y.encodeStateVector(peerDocB);
        peerDocB.transact(() => {
            peerDocB.getMap('glyph').set('name', 'fuzz.swapA');
        });
        const deltaB = Y.encodeStateAsUpdate(peerDocB, beforeB);

        // 1. catalog:* arrives FIRST with post-swap names.
        const postSwapCatalog = catalogFromCoreJson(fontJson);
        postSwapCatalog.glyphCatalog[idA] = {
            ...postSwapCatalog.glyphCatalog[idA],
            name: 'fuzz.swapB'
        };
        postSwapCatalog.glyphCatalog[idB] = {
            ...postSwapCatalog.glyphCatalog[idB],
            name: 'fuzz.swapA'
        };
        bridge.syncCloudOwnedProjection(postSwapCatalog);

        // 2. glyph:idA arrives, evicting idB (recording idB's previous name 'fuzz.swapB').
        bridge.applyDocumentCheckpoint(`glyph:${idA}`, deltaA);
        expect(bridge._blockedShardPreviousName.get(idB)).toBe('fuzz.swapB');

        // 3. glyph:idB arrives and records fuzz.swapB -> fuzz.swapA in _recentShardRenames.
        bridge.applyDocumentCheckpoint(`glyph:${idB}`, deltaB);
        expect(bridge.glyphDocumentIdForName('fuzz.swapB')).toBe(
            `glyph:${idA}`
        );
        expect(bridge.glyphDocumentIdForName('fuzz.swapA')).toBe(
            `glyph:${idB}`
        );
        expect(bridge._recentShardRenames.get('fuzz.swapA')).toBe('fuzz.swapB');
        expect(bridge._recentShardRenames.get('fuzz.swapB')).toBe('fuzz.swapA');

        // 4. Late font-core update must NOT double-swap the index back.
        bridge._applyGlyphNameRemapsFromEntries(
            [
                {
                    glyphRenames: [
                        { oldName: 'fuzz.swapA', newName: 'fuzz.swapB' },
                        { oldName: 'fuzz.swapB', newName: 'fuzz.swapA' }
                    ]
                }
            ],
            'redo',
            { skipLandedShardRenames: true }
        );
        expect(bridge.glyphDocumentIdForName('fuzz.swapB')).toBe(
            `glyph:${idA}`
        );
        expect(bridge.glyphDocumentIdForName('fuzz.swapA')).toBe(
            `glyph:${idB}`
        );
        expect(bridge._glyphNameById.get(idA)).toBe('fuzz.swapB');
        expect(bridge._glyphNameById.get(idB)).toBe('fuzz.swapA');

        peerDocA.destroy();
        peerDocB.destroy();
        bridge.destroy();
    });

    it('handles partial out-of-order 3-way cyclic rename (glyph:idA -> glyph:idB -> font-core -> glyph:idC) without orphaning or aliasing (Cycle 106 P1 #2)', () => {
        const fontJson = {
            upm: 1000,
            masters: [{ id: 'layer-1', name: 'Regular', location: {} }],
            glyphs: [
                {
                    name: 'cycA',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 410,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'cycB',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 520,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'cycC',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 630,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ]
        };
        applyCloudOwnedData(fontJson);
        const bridge = new PatchSyncEngine('cycle-106-p1-2-three-way');
        bridge.initFromJson(fontJson);
        bridge.syncCloudOwnedProjection(catalogFromCoreJson(fontJson));
        const idA = fontJson.glyphs.find((g) => g.name === 'cycA').id;
        const idB = fontJson.glyphs.find((g) => g.name === 'cycB').id;
        const idC = fontJson.glyphs.find((g) => g.name === 'cycC').id;

        const makeRenameDelta = (glyphId, newName) => {
            const peerDoc = new Y.Doc();
            Y.applyUpdate(
                peerDoc,
                bridge.encodeDocumentState(`glyph:${glyphId}`)
            );
            const before = Y.encodeStateVector(peerDoc);
            peerDoc.transact(() => {
                peerDoc.getMap('glyph').set('name', newName);
            });
            const delta = Y.encodeStateAsUpdate(peerDoc, before);
            peerDoc.destroy();
            return delta;
        };

        const deltaA = makeRenameDelta(idA, 'cycB');
        const deltaB = makeRenameDelta(idB, 'cycC');
        const deltaC = makeRenameDelta(idC, 'cycA');

        // 1. glyph:idA (cycA -> cycB) arrives first (blocked on idB).
        bridge.applyDocumentCheckpoint(`glyph:${idA}`, deltaA);
        // 2. glyph:idB (cycB -> cycC) arrives second (unblocks idA -> cycB, blocks idB on idC).
        bridge.applyDocumentCheckpoint(`glyph:${idB}`, deltaB);
        expect(bridge.glyphDocumentIdForName('cycB')).toBe(`glyph:${idA}`);
        expect(bridge._recentShardRenames.get('cycA')).toBe('cycB');
        expect(bridge._blockedShardPreviousName.get(idB)).toBe('cycB');

        // 3. font-core arrives BEFORE glyph:idC.
        bridge._applyGlyphNameRemapsFromEntries(
            [
                {
                    glyphRenames: [
                        { oldName: 'cycA', newName: 'cycB' },
                        { oldName: 'cycB', newName: 'cycC' },
                        { oldName: 'cycC', newName: 'cycA' }
                    ]
                }
            ],
            'redo',
            { skipLandedShardRenames: true }
        );
        expect(bridge.glyphDocumentIdForName('cycB')).toBe(`glyph:${idA}`);
        expect(bridge.glyphDocumentIdForName('cycC')).toBe(`glyph:${idB}`);
        expect(bridge.glyphDocumentIdForName('cycA')).toBe(`glyph:${idC}`);
        expect(bridge._glyphNameById.get(idA)).toBe('cycB');
        expect(bridge._glyphNameById.get(idB)).toBe('cycC');
        expect(bridge._glyphNameById.get(idC)).toBe('cycA');

        // 4. glyph:idC (cycC -> cycA) arrives last.
        bridge.applyDocumentCheckpoint(`glyph:${idC}`, deltaC);
        expect(bridge.glyphDocumentIdForName('cycB')).toBe(`glyph:${idA}`);
        expect(bridge.glyphDocumentIdForName('cycC')).toBe(`glyph:${idB}`);
        expect(bridge.glyphDocumentIdForName('cycA')).toBe(`glyph:${idC}`);
        expect(bridge._glyphNameById.get(idA)).toBe('cycB');
        expect(bridge._glyphNameById.get(idB)).toBe('cycC');
        expect(bridge._glyphNameById.get(idC)).toBe('cycA');

        bridge.destroy();
    });

    it('handles partial out-of-order 2-way cyclic swap (glyph:idA -> font-core -> glyph:idB) without orphaning or aliasing (Cycle 106 P1 #2)', () => {
        const fontJson = {
            upm: 1000,
            masters: [{ id: 'layer-1', name: 'Regular', location: {} }],
            glyphs: [
                {
                    name: 'swapA',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 410,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'swapB',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 620,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ]
        };
        applyCloudOwnedData(fontJson);
        const bridge = new PatchSyncEngine('cycle-106-p1-2-two-way');
        bridge.initFromJson(fontJson);
        bridge.syncCloudOwnedProjection(catalogFromCoreJson(fontJson));
        const idA = fontJson.glyphs.find((g) => g.name === 'swapA').id;
        const idB = fontJson.glyphs.find((g) => g.name === 'swapB').id;

        const makeRenameDelta = (glyphId, newName) => {
            const peerDoc = new Y.Doc();
            Y.applyUpdate(
                peerDoc,
                bridge.encodeDocumentState(`glyph:${glyphId}`)
            );
            const before = Y.encodeStateVector(peerDoc);
            peerDoc.transact(() => {
                peerDoc.getMap('glyph').set('name', newName);
            });
            const delta = Y.encodeStateAsUpdate(peerDoc, before);
            peerDoc.destroy();
            return delta;
        };

        const deltaA = makeRenameDelta(idA, 'swapB');
        const deltaB = makeRenameDelta(idB, 'swapA');

        // 1. glyph:idA (swapA -> swapB) arrives first (blocked on idB).
        bridge.applyDocumentCheckpoint(`glyph:${idA}`, deltaA);
        expect(bridge._blockedShardPreviousName.get(idA)).toBe('swapA');

        // 2. font-core arrives BEFORE glyph:idB.
        bridge._applyGlyphNameRemapsFromEntries(
            [
                {
                    glyphRenames: [
                        { oldName: 'swapA', newName: 'swapB' },
                        { oldName: 'swapB', newName: 'swapA' }
                    ]
                }
            ],
            'redo',
            { skipLandedShardRenames: true }
        );
        expect(bridge.glyphDocumentIdForName('swapB')).toBe(`glyph:${idA}`);
        expect(bridge.glyphDocumentIdForName('swapA')).toBe(`glyph:${idB}`);
        expect(bridge._glyphNameById.get(idA)).toBe('swapB');
        expect(bridge._glyphNameById.get(idB)).toBe('swapA');

        // 3. glyph:idB (swapB -> swapA) arrives last.
        bridge.applyDocumentCheckpoint(`glyph:${idB}`, deltaB);
        expect(bridge.glyphDocumentIdForName('swapB')).toBe(`glyph:${idA}`);
        expect(bridge.glyphDocumentIdForName('swapA')).toBe(`glyph:${idB}`);
        expect(bridge._glyphNameById.get(idA)).toBe('swapB');
        expect(bridge._glyphNameById.get(idB)).toBe('swapA');

        bridge.destroy();
    });

    it('CT-322: sparse cyclic or chain partner does not steal a resident glyph that already landed', () => {
        for (const partnerTarget of ['swapA', 'swapC']) {
            const fontJson = {
                upm: 1000,
                masters: [{ id: 'layer-1', name: 'Regular', location: {} }],
                glyphs: [
                    {
                        name: 'swapA',
                        layers: [
                            {
                                id: 'layer-1',
                                master: {
                                    type: 'DefaultForMaster',
                                    master: 'layer-1'
                                },
                                width: 410,
                                shapes: [],
                                anchors: [],
                                guides: []
                            }
                        ]
                    }
                ]
            };
            applyCloudOwnedData(fontJson);
            const bridge = new PatchSyncEngine(
                `ct-322-sparse-partner-${partnerTarget}`
            );
            bridge.initFromJson(fontJson);
            bridge.syncCloudOwnedProjection(catalogFromCoreJson(fontJson));
            const idA = fontJson.glyphs.find((g) => g.name === 'swapA').id;

            // Resident glyph idA lands at swapB first (partner swapB is sparse/unloaded).
            const peerDoc = new Y.Doc();
            Y.applyUpdate(peerDoc, bridge.encodeDocumentState(`glyph:${idA}`));
            const before = Y.encodeStateVector(peerDoc);
            peerDoc.transact(() => {
                peerDoc.getMap('glyph').set('name', 'swapB');
            });
            const deltaA = Y.encodeStateAsUpdate(peerDoc, before);
            peerDoc.destroy();

            bridge.applyDocumentCheckpoint(`glyph:${idA}`, deltaA);
            expect(bridge.glyphDocumentIdForName('swapB')).toBe(`glyph:${idA}`);
            expect(bridge._recentShardRenames.get('swapA')).toBe('swapB');

            // font-core arrives with both swapA -> swapB (already landed) and
            // sparse partner swapB -> swapA / swapC. The unloaded partner must
            // not resolve to idA and steal it away from swapB.
            bridge._applyGlyphNameRemapsFromEntries(
                [
                    {
                        glyphRenames: [
                            { oldName: 'swapA', newName: 'swapB' },
                            { oldName: 'swapB', newName: partnerTarget }
                        ]
                    }
                ],
                'redo',
                { skipLandedShardRenames: true }
            );

            expect(bridge.glyphDocumentIdForName('swapB')).toBe(`glyph:${idA}`);
            expect(bridge._glyphNameById.get(idA)).toBe('swapB');
            expect(bridge.glyphDocumentIdForName(partnerTarget)).toBeNull();

            bridge.destroy();
        }
    });

    it('CT-322: _teardownGlyphShard clears _blockedShardPreviousName so late font-core remaps cannot re-index a torn-down shard', () => {
        const fontJson = {
            upm: 1000,
            masters: [{ id: 'layer-1', name: 'Regular', location: {} }],
            glyphs: [
                {
                    name: 'dropA',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 410,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'dropB',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 520,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ]
        };
        applyCloudOwnedData(fontJson);
        const bridge = new PatchSyncEngine('ct-322-teardown-blocked');
        bridge.initFromJson(fontJson);
        bridge.syncCloudOwnedProjection(catalogFromCoreJson(fontJson));
        const idA = fontJson.glyphs.find((g) => g.name === 'dropA').id;

        const peerDoc = new Y.Doc();
        Y.applyUpdate(peerDoc, bridge.encodeDocumentState(`glyph:${idA}`));
        const before = Y.encodeStateVector(peerDoc);
        peerDoc.transact(() => {
            peerDoc.getMap('glyph').set('name', 'dropB');
        });
        const deltaA = Y.encodeStateAsUpdate(peerDoc, before);
        peerDoc.destroy();

        // idA is blocked on dropB, recording idA -> dropA in _blockedShardPreviousName.
        bridge.applyDocumentCheckpoint(`glyph:${idA}`, deltaA);
        expect(bridge._blockedShardPreviousName.get(idA)).toBe('dropA');

        // Teardown removes the shard and must also clear _blockedShardPreviousName.
        bridge._teardownGlyphShard(idA);
        expect(bridge._blockedShardPreviousName.has(idA)).toBe(false);

        // Remove any remaining name index for idA (as unload does) and verify a
        // late font-core remap cannot re-index the torn-down shard via
        // _blockedShardPreviousName.
        bridge._forgetGlyphNameForId(idA);
        bridge._applyGlyphNameRemapsFromEntries(
            [
                {
                    glyphRenames: [{ oldName: 'dropA', newName: 'dropC' }]
                }
            ],
            'redo',
            { skipLandedShardRenames: true }
        );
        expect(bridge.glyphDocumentIdForName('dropC')).toBeNull();
        expect(bridge._glyphNameById.has(idA)).toBe(false);

        bridge.destroy();
    });

    it('CT-328a: syncFontDepsFromFontJson overlays live _glyphIdByName over stale swapped glyphCatalog', () => {
        const makeDrawing = (shapes = []) => ({
            id: 'layer-1',
            master: { type: 'DefaultForMaster', master: 'layer-1' },
            width: 500,
            shapes,
            anchors: [],
            guides: []
        });
        const fontJson = {
            upm: 1000,
            masters: [{ id: 'layer-1', name: 'Regular', location: {} }],
            glyphs: [
                {
                    name: 'swapA',
                    layers: [makeDrawing()]
                },
                {
                    name: 'swapB',
                    layers: [makeDrawing()]
                },
                {
                    name: 'swapRef',
                    leftMetricsKey: '=swapA',
                    layers: [
                        makeDrawing([
                            {
                                reference: 'swapA',
                                transform: [1, 0, 0, 1, 0, 0]
                            }
                        ])
                    ]
                }
            ]
        };
        applyCloudOwnedData(fontJson);
        const bridge = new PatchSyncEngine('ct-328a-swapped-catalog');
        bridge.initFromJson(fontJson);

        const idA = fontJson.glyphs.find((g) => g.name === 'swapA').id;
        const idB = fontJson.glyphs.find((g) => g.name === 'swapB').id;
        const swapRefId = fontJson.glyphs.find((g) => g.name === 'swapRef').id;

        // Simulate a cyclic swap undo where live `_glyphIdByName` is already
        // restored (`swapA -> idA`, `swapB -> idB`), while the deferred
        // `glyphCatalog` projection still holds the stale swapped names
        // (`idA -> swapB`, `idB -> swapA`).
        const owned = catalogFromCoreJson(fontJson);
        owned.glyphCatalog[idA].name = 'swapB';
        owned.glyphCatalog[idB].name = 'swapA';

        bridge.syncFontDepsFromFontJson(fontJson, ['swapRef']);

        const edges = readFontDepsIndex(bridge.depsDoc.getMap('deps')).edges;
        expect(edges[swapRefId]).toEqual({ [idA]: 'both' });
        expect(edges[swapRefId][idB]).toBeUndefined();

        bridge.destroy();
    });

    it('CT-328b: replay metrics recompute helpers skip rename history items so stale pre-rename fontModel widths are not written', () => {
        const fontJson = {
            upm: 1000,
            masters: [{ id: 'layer-1', name: 'Regular', location: {} }],
            glyphs: [
                {
                    name: 'swapA',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 410,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'swapB',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 620,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'swapRef',
                    leftMetricsKey: '=swapA',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 410,
                            shapes: [
                                {
                                    reference: 'swapA',
                                    transform: [1, 0, 0, 1, 0, 0]
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ]
        };
        applyCloudOwnedData(fontJson);
        const bridge = new PatchSyncEngine('ct-328b-rename-replay-metrics');
        bridge.initFromJson(fontJson);

        const swapRefGlyph = fontJson.glyphs.find((g) => g.name === 'swapRef');
        const swapRefId = swapRefGlyph.id;
        const recomputeMetricsKeys = jest.fn(() => {
            // If called against a stale pre-rename fontModel, this would
            // overwrite swapRef's width with the stale 620 width.
            swapRefGlyph.layers[0].width = 620;
            return new Set(['swapRef']);
        });
        const previousFontManager = window.fontManager;
        window.fontManager = {
            currentFont: {
                fontModel: {
                    findGlyph: (name) =>
                        name === 'swapRef'
                            ? {
                                  name: 'swapRef',
                                  drawings: [
                                      {
                                          id: 'layer-1',
                                          is_background: false,
                                          isAutomaticAlignedDrawing: () =>
                                              false,
                                          invalidateContentCaches: () => {}
                                      }
                                  ],
                                  findDrawingById: (id) =>
                                      id === 'layer-1'
                                          ? {
                                                id: 'layer-1',
                                                is_background: false,
                                                isAutomaticAlignedDrawing: () =>
                                                    false,
                                                invalidateContentCaches:
                                                    () => {}
                                            }
                                          : null
                              }
                            : null,
                    recomputeMetricsKeys,
                    invalidateMetricsKeyDependencyEntries: () => {},
                    invalidateReverseComponentIndex: () => {}
                }
            }
        };

        try {
            const renameItem = {
                id: 'rename-swap-1',
                label: 'Rename glyphs',
                timestamp: Date.now(),
                entries: [
                    {
                        op: 'set',
                        path: 'glyphs.swapA.name',
                        oldValue: 'swapA',
                        newValue: 'swapB',
                        glyphRenames: [
                            { oldName: 'swapA', newName: 'swapB' },
                            { oldName: 'swapB', newName: 'swapA' }
                        ]
                    },
                    {
                        op: 'set',
                        path: 'glyphs.swapRef.leftMetricsKey',
                        oldValue: '=swapA',
                        newValue: '=swapB'
                    },
                    {
                        op: 'set',
                        path: 'glyphs.swapRef.layers.layer-1.width',
                        oldValue: 410,
                        newValue: 620
                    }
                ]
            };

            expect(
                bridge._recomputeOriginMetricsKeysAfterReplay(renameItem)
            ).toEqual([]);
            expect(bridge._recomputeMetricsKeysAfterReplay(renameItem)).toEqual(
                []
            );
            expect(recomputeMetricsKeys).not.toHaveBeenCalled();

            const glyphDoc = bridge._docForId(`glyph:${swapRefId}`);
            const yLayer = glyphDoc
                .getMap('glyph')
                .get('layers')
                .get('layer-1');
            expect(yLayer.get('width')).toBe(410);
        } finally {
            window.fontManager = previousFontManager;
            bridge.destroy();
        }
    });

    test('CT-329: first-time hydration settles superseded pre-hydration revisions in _glyphRevisionsAwaitingFetch', () => {
        const fontJson = {
            upm: 1000,
            masters: [{ id: 'layer-1', name: 'Regular', location: {} }],
            glyphs: [
                {
                    name: 'A',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 410,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ]
        };
        applyCloudOwnedData(fontJson);
        const bridge = new PatchSyncEngine('ct-329-sparse-hydrate-awaiting');
        try {
            bridge.initFromJson(fontJson);

            const dormantId = 'glyph-dormant-ct329';
            const docId = `glyph:${dormantId}`;
            // Simulate two revision-feed entries arriving while the glyph shard
            // is unloaded in sparse mode (creation :32, then rename :34/33-34).
            bridge._glyphRevisionFeed.set(dormantId, 'peer:34/33-34');
            bridge._addAwaitingGlyphRevision(dormantId, 'peer:32');
            bridge._addAwaitingGlyphRevision(dormantId, 'peer:34/33-34');
            expect(
                bridge._glyphRevisionsAwaitingFetch.get(dormantId)?.size
            ).toBe(2);

            // Build a full-state snapshot for the dormant glyph at head :34/33-34.
            const remoteDoc = new Y.Doc();
            remoteDoc.transact(() => {
                const yGlyph = remoteDoc.getMap('glyph');
                yGlyph.set('name', 'B');
                const yLayers = new Y.Map();
                const yLayer = new Y.Map();
                yLayer.set('id', 'layer-1');
                yLayer.set('width', 520);
                yLayers.set('layer-1', yLayer);
                yGlyph.set('layers', yLayers);
                const ySync = remoteDoc.getMap('sync');
                ySync.set('revision', 'peer:34/33-34');
            });
            const snapshot = Y.encodeStateAsUpdate(remoteDoc);
            remoteDoc.destroy();

            bridge.applyDocumentCatchUp(docId, snapshot);

            expect(bridge.hasResidentGlyphDocument(docId)).toBe(true);
            expect(bridge._glyphRevisionsAwaitingFetch.has(dormantId)).toBe(
                false
            );
        } finally {
            bridge.destroy();
        }
    });

    test('CT-336: _applyHistoryItem returns [] without running any post-replay helper on cyclic rename replay', () => {
        const fontJson = {
            upm: 1000,
            masters: [{ id: 'layer-1', name: 'Regular', location: {} }],
            glyphs: [
                {
                    name: 'swapA',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 400,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'swapB',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 600,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ]
        };
        applyCloudOwnedData(fontJson);
        const bridge = new PatchSyncEngine('ct-336-apply-history-rename-guard');
        try {
            bridge.initFromJson(fontJson);

            const renameItem = {
                id: 'rename-swap-ct336',
                label: 'Rename glyphs',
                timestamp: Date.now(),
                entries: [
                    {
                        op: 'set',
                        path: 'glyphs.swapA.name',
                        oldValue: 'swapA',
                        newValue: 'swapB',
                        glyphRenames: [
                            { oldName: 'swapA', newName: 'swapB' },
                            { oldName: 'swapB', newName: 'swapA' }
                        ]
                    }
                ]
            };

            const replaySpy = jest
                .spyOn(bridge, '_replayHistoryEntries')
                .mockImplementation(() => {});
            const recomposeStaleSpy = jest.spyOn(
                bridge,
                '_recomposeStaleAutomaticDrawingsAfterReplay'
            );
            const originMetricsSpy = jest.spyOn(
                bridge,
                '_recomputeOriginMetricsKeysAfterReplay'
            );
            const resettleDerivedSpy = jest.spyOn(
                bridge,
                '_resettleDerivedDrawingsAfterOriginReplay'
            );
            const reflowSpy = jest.spyOn(
                bridge,
                '_reflowDependentsAfterReplay'
            );
            const kerningLigaturesSpy = jest.spyOn(
                bridge,
                '_recomposeAutomaticLigaturesAfterKerningReplay'
            );
            const metricsKeysSpy = jest.spyOn(
                bridge,
                '_recomputeMetricsKeysAfterReplay'
            );

            // Case 1: prepared.itemRenames is populated.
            const preparedWithRenames = {
                resettleDerivedDrawings: true,
                orderedEntries: renameItem.entries,
                itemRenames: [
                    { oldName: 'swapA', newName: 'swapB' },
                    { oldName: 'swapB', newName: 'swapA' }
                ],
                plan: []
            };
            expect(
                bridge._applyHistoryItem(
                    renameItem,
                    'undo',
                    preparedWithRenames,
                    []
                )
            ).toEqual([]);
            expect(replaySpy).toHaveBeenCalledTimes(1);

            // Case 2: prepared.itemRenames is empty, entries carry glyphRenames.
            const preparedEmptyRenames = {
                resettleDerivedDrawings: false,
                orderedEntries: renameItem.entries,
                itemRenames: [],
                plan: []
            };
            expect(
                bridge._applyHistoryItem(
                    renameItem,
                    'redo',
                    preparedEmptyRenames,
                    []
                )
            ).toEqual([]);
            expect(replaySpy).toHaveBeenCalledTimes(2);

            expect(recomposeStaleSpy).not.toHaveBeenCalled();
            expect(originMetricsSpy).not.toHaveBeenCalled();
            expect(resettleDerivedSpy).not.toHaveBeenCalled();
            expect(reflowSpy).not.toHaveBeenCalled();
            expect(kerningLigaturesSpy).not.toHaveBeenCalled();
            expect(metricsKeysSpy).not.toHaveBeenCalled();
        } finally {
            bridge.destroy();
        }
    });

    test('CT-337: _recomputeMetricsKeysAfterReplay persists paired materialized background_layer_id drawings', () => {
        const fontJson = {
            upm: 1000,
            masters: [{ id: 'layer-1', name: 'Regular', location: {} }],
            glyphs: [
                {
                    name: 'A',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 500,
                            background_layer_id: 'layer-1-bg',
                            shapes: [],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'layer-1-bg',
                            master: {
                                type: 'AssociatedWithMaster',
                                master: 'layer-1'
                            },
                            is_background: true,
                            width: 500,
                            shapes: [
                                {
                                    nodes: [
                                        { x: 10, y: 0, nodetype: 'Line' },
                                        { x: 110, y: 0, nodetype: 'Line' },
                                        { x: 110, y: 500, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ]
        };
        applyCloudOwnedData(fontJson);
        const bridge = new PatchSyncEngine('ct-337-metrics-keys-bg');
        const glyphAId = fontJson.glyphs[0].id;
        const previousFontManager = window.fontManager;
        try {
            bridge.initFromJson(fontJson);
            const glyphA = bridge.getDocView().glyphs[0];

            window.fontManager = {
                currentFont: {
                    fontModel: {
                        findGlyph: (name) =>
                            name === 'A'
                                ? {
                                      name: 'A',
                                      drawings: [
                                          {
                                              id: 'layer-1',
                                              is_background: false
                                          }
                                      ]
                                  }
                                : null,
                        invalidateReverseComponentIndex: () => {},
                        recomputeMetricsKeys: () => {
                            // Simulate LSB metrics-key shift moving foreground
                            // width and translating paired materialized bg.
                            glyphA.layers[0].width = 540;
                            glyphA.layers[1].shapes[0].nodes.forEach((n) => {
                                n.x += 40;
                            });
                            return new Set(['A']);
                        }
                    }
                }
            };

            bridge._historyReplaySession = {
                kind: 'replaying',
                baselines: new Set(),
                dependentRollbacks: [],
                dependentTargets: []
            };
            const item = {
                id: 'metrics-key-ct337',
                label: 'Set metric left',
                timestamp: Date.now(),
                entries: [
                    {
                        op: 'set',
                        path: 'glyphs.A.format_specific.metric_left',
                        oldValue: null,
                        newValue: '=B'
                    }
                ]
            };

            const written = bridge._recomputeMetricsKeysAfterReplay(item);
            expect(written).toEqual([
                { glyphName: 'A', layerId: 'layer-1' },
                { glyphName: 'A', layerId: 'layer-1-bg' }
            ]);
            expect(bridge._historyReplaySession.dependentTargets).toEqual([
                { glyphName: 'A', layerId: 'layer-1' },
                { glyphName: 'A', layerId: 'layer-1-bg' }
            ]);

            const { fromYDrawing } = require('../js/change-bridge-ydoc');
            const glyphDoc = bridge._docForId(`glyph:${glyphAId}`);
            const yLayers = glyphDoc.getMap('glyph').get('layers');
            expect(yLayers.get('layer-1').get('width')).toBe(540);
            const bgJson = fromYDrawing(yLayers.get('layer-1-bg'));
            expect(bgJson.shapes[0].nodes[0].x).toBe(50);
            expect(bgJson.shapes[0].nodes[1].x).toBe(150);
        } finally {
            bridge._historyReplaySession = { kind: 'idle' };
            window.fontManager = previousFontManager;
            bridge.destroy();
        }
    });

    test('CT-337: _recomposeAutomaticLigaturesAfterKerningReplay persists paired materialized background_layer_id drawings', () => {
        const fontJson = {
            upm: 1000,
            masters: [
                {
                    id: 'layer-1',
                    name: 'Regular',
                    location: {},
                    kerning: { 'f,i': -20 }
                }
            ],
            glyphs: [
                {
                    name: 'f_i',
                    layers: [
                        {
                            id: 'layer-1',
                            master: {
                                type: 'DefaultForMaster',
                                master: 'layer-1'
                            },
                            width: 600,
                            background_layer_id: 'layer-1-bg',
                            shapes: [],
                            anchors: [],
                            guides: []
                        },
                        {
                            id: 'layer-1-bg',
                            master: {
                                type: 'AssociatedWithMaster',
                                master: 'layer-1'
                            },
                            is_background: true,
                            width: 600,
                            shapes: [
                                {
                                    nodes: [
                                        { x: 20, y: 0, nodetype: 'Line' },
                                        { x: 120, y: 0, nodetype: 'Line' },
                                        { x: 120, y: 500, nodetype: 'Line' }
                                    ],
                                    closed: true
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ]
        };
        applyCloudOwnedData(fontJson);
        const bridge = new PatchSyncEngine('ct-337-kerning-ligature-bg');
        const ligGlyphId = fontJson.glyphs[0].id;
        const previousFontManager = window.fontManager;
        try {
            bridge.initFromJson(fontJson);
            const ligGlyph = bridge.getDocView().glyphs[0];

            const ligGlyphModel = {
                name: 'f_i',
                drawings: [
                    {
                        id: 'layer-1',
                        is_background: false,
                        isAutomaticAlignedDrawing: () => true,
                        components: [{ reference: 'f' }, { reference: 'i' }]
                    }
                ]
            };
            window.fontManager = {
                currentFont: {
                    fontModel: {
                        glyphs: [ligGlyphModel],
                        findGlyph: (name) =>
                            name === 'f_i' ? ligGlyphModel : null,
                        rebuildAutomaticCompositesForGlyphs: () => {
                            ligGlyph.layers[0].width = 580;
                            return new Set(['f_i']);
                        },
                        recomputeMetricsKeys: () => {
                            // Simulate metrics-key LSB shift translating
                            // paired materialized background drawing.
                            ligGlyph.layers[1].shapes[0].nodes.forEach((n) => {
                                n.x += 25;
                            });
                            return new Set(['f_i']);
                        }
                    }
                }
            };

            bridge._historyReplaySession = {
                kind: 'replaying',
                baselines: new Set(),
                dependentRollbacks: [],
                dependentTargets: []
            };
            const item = {
                id: 'kerning-ct337',
                label: 'Edit kerning',
                timestamp: Date.now(),
                entries: [
                    {
                        op: 'set',
                        path: 'masters.0.kerning.f,i',
                        oldValue: 0,
                        newValue: -20
                    }
                ]
            };

            const written =
                bridge._recomposeAutomaticLigaturesAfterKerningReplay(item);
            expect(written).toEqual([
                { glyphName: 'f_i', layerId: 'layer-1' },
                { glyphName: 'f_i', layerId: 'layer-1-bg' }
            ]);
            expect(bridge._historyReplaySession.dependentTargets).toEqual([
                { glyphName: 'f_i', layerId: 'layer-1' },
                { glyphName: 'f_i', layerId: 'layer-1-bg' }
            ]);

            const { fromYDrawing } = require('../js/change-bridge-ydoc');
            const glyphDoc = bridge._docForId(`glyph:${ligGlyphId}`);
            const yLayers = glyphDoc.getMap('glyph').get('layers');
            expect(yLayers.get('layer-1').get('width')).toBe(580);
            const bgJson = fromYDrawing(yLayers.get('layer-1-bg'));
            expect(bgJson.shapes[0].nodes[0].x).toBe(45);
            expect(bgJson.shapes[0].nodes[1].x).toBe(145);
        } finally {
            bridge._historyReplaySession = { kind: 'idle' };
            window.fontManager = previousFontManager;
            bridge.destroy();
        }
    });

    test('CT-343: sparse undo of a glyph edit is blocked when a dependent glyph is unloaded, and succeeds once hydrated', () => {
        const fontJson = {
            upm: 1000,
            masters: [
                {
                    id: 'M1',
                    name: { dflt: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: {}
                }
            ],
            glyphs: [
                {
                    name: 'o',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'p',
                    leftMetricsKey: '=o',
                    format_specific: { metric_left: '=o' },
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'o_comp',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: [{ reference: 'o' }],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ]
        };
        applyCloudOwnedData(fontJson);
        const bridge = new PatchSyncEngine('ct-343-sparse-undo-glyph');
        try {
            bridge.initFromJson(fontJson);
            const oId = fontJson.glyphs[0].id;
            const pId = fontJson.glyphs[1].id;
            const compId = fontJson.glyphs[2].id;
            const deps = buildFontDepsIndex(fontJson);
            bridge.depsDoc.transact(() => {
                writeFontDepsYMap(bridge.depsDoc.getMap('deps'), deps);
            });
            bridge._depsVersion += 1;

            // Make a local edit while all glyphs are resident.
            bridge.recordChange(
                ['glyphs', 'o', 'layers', 'M1'],
                'width',
                500,
                560
            );
            expect(bridge.getDocView().glyphs[0].layers[0].width).toBe(560);

            // Snapshot dependent docs, then enter sparse session and unload them.
            const pState = Y.encodeStateAsUpdate(
                bridge._docForId(glyphDocumentId(pId))
            );
            const compState = Y.encodeStateAsUpdate(
                bridge._docForId(glyphDocumentId(compId))
            );
            bridge.beginSparseWorkingSet([oId]);
            bridge.unloadCleanGlyphDocuments([oId], { ignorePeers: true });
            expect(bridge.hasResidentGlyphDocument(glyphDocumentId(pId))).toBe(
                false
            );
            expect(
                bridge.hasResidentGlyphDocument(glyphDocumentId(compId))
            ).toBe(false);

            const problems = [];
            bridge.onHistoryReplayProblem((problem) => problems.push(problem));

            expect(bridge.undo()).toBeNull();
            expect(problems).toHaveLength(1);
            expect(problems[0]).toMatchObject({
                kind: 'blocked',
                reason: 'document-not-loaded',
                historyAction: 'undo'
            });
            expect(problems[0].documentIds).toEqual(
                expect.arrayContaining([
                    glyphDocumentId(pId),
                    glyphDocumentId(compId)
                ])
            );
            // Neither the document nor the history stack moved.
            expect(bridge.getDocView().glyphs[0].layers[0].width).toBe(560);
            expect(bridge.canUndo()).toBe(true);

            // Hydrate both dependents and retry undo.
            bridge.applySnapshotBytes([
                { documentId: glyphDocumentId(pId), bytes: pState },
                { documentId: glyphDocumentId(compId), bytes: compState }
            ]);
            expect(bridge.undo()).toBeTruthy();
            expect(bridge.getDocView().glyphs[0].layers[0].width).toBe(500);
        } finally {
            bridge.destroy();
        }
    });

    test('CT-343: sparse undo of a kerning edit is blocked when a dependent automatic ligature is unloaded', () => {
        const fontJson = {
            upm: 1000,
            masters: [
                {
                    id: 'M1',
                    name: { dflt: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: { 'f:i': 0 }
                }
            ],
            glyphs: [
                {
                    name: 'f',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 350,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'i',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 250,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'f_i',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 600,
                            shapes: [{ reference: 'f' }, { reference: 'i' }],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ]
        };
        applyCloudOwnedData(fontJson);
        const bridge = new PatchSyncEngine('ct-343-sparse-undo-kerning');
        try {
            bridge.initFromJson(fontJson);
            const fId = fontJson.glyphs[0].id;
            const iId = fontJson.glyphs[1].id;
            const ligId = fontJson.glyphs[2].id;
            const deps = buildFontDepsIndex(fontJson);
            bridge.depsDoc.transact(() => {
                writeFontDepsYMap(bridge.depsDoc.getMap('deps'), deps);
            });
            bridge._depsVersion += 1;

            bridge.recordChange(['masters', 0, 'kerning'], 'f:i', 0, -25);
            expect(bridge.getDocView().masters[0].kerning['f:i']).toBe(-25);

            const ligState = Y.encodeStateAsUpdate(
                bridge._docForId(glyphDocumentId(ligId))
            );
            bridge.beginSparseWorkingSet([fId, iId]);
            bridge.unloadCleanGlyphDocuments([fId, iId], {
                ignorePeers: true
            });
            expect(
                bridge.hasResidentGlyphDocument(glyphDocumentId(ligId))
            ).toBe(false);

            const problems = [];
            bridge.onHistoryReplayProblem((problem) => problems.push(problem));

            expect(bridge.undo()).toBeNull();
            expect(problems).toHaveLength(1);
            expect(problems[0]).toMatchObject({
                kind: 'blocked',
                reason: 'document-not-loaded',
                historyAction: 'undo'
            });
            expect(problems[0].documentIds).toContain(glyphDocumentId(ligId));
            expect(bridge.getDocView().masters[0].kerning['f:i']).toBe(-25);

            bridge.applySnapshotBytes([
                { documentId: glyphDocumentId(ligId), bytes: ligState }
            ]);
            expect(bridge.undo()).toBeTruthy();
            expect(bridge.getDocView().masters[0].kerning['f:i']).toBe(0);
        } finally {
            bridge.destroy();
        }
    });

    test('CT-343: sparse undo/redo of a leftMetricsKey metadata edit is blocked when prerequisite glyph is unloaded', () => {
        const fontJson = {
            upm: 1000,
            masters: [
                {
                    id: 'M1',
                    name: { dflt: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: {}
                }
            ],
            glyphs: [
                {
                    name: 'o',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'p',
                    format_specific: {},
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ]
        };
        applyCloudOwnedData(fontJson);
        const bridge = new PatchSyncEngine('ct-343-sparse-metrics-key');
        try {
            bridge.initFromJson(fontJson);
            const oId = fontJson.glyphs[0].id;
            const pId = fontJson.glyphs[1].id;

            // Record setting metric_left = '=o' on p, then clearing it.
            bridge.recordChange(
                ['glyphs', 'p', 'format_specific'],
                'metric_left',
                undefined,
                '=o'
            );
            bridge.recordChange(
                ['glyphs', 'p', 'format_specific'],
                'metric_left',
                '=o',
                ''
            );

            // Snapshot o, then enter sparse mode and unload o.
            const oState = Y.encodeStateAsUpdate(
                bridge._docForId(glyphDocumentId(oId))
            );
            bridge.beginSparseWorkingSet([pId]);
            bridge.unloadCleanGlyphDocuments([pId], { ignorePeers: true });
            expect(bridge.hasResidentGlyphDocument(glyphDocumentId(oId))).toBe(
                false
            );

            const problems = [];
            bridge.onHistoryReplayProblem((problem) => problems.push(problem));

            // Undo of clearing metric_left replays '=o' -> blocked on missing o.
            expect(bridge.undo()).toBeNull();
            expect(problems).toHaveLength(1);
            expect(problems[0]).toMatchObject({
                kind: 'blocked',
                reason: 'document-not-loaded',
                historyAction: 'undo'
            });
            expect(problems[0].documentIds).toContain(glyphDocumentId(oId));

            // Hydrate o, undo both edits cleanly so redo stack has '=o'.
            bridge.applySnapshotBytes([
                { documentId: glyphDocumentId(oId), bytes: oState }
            ]);
            expect(bridge.undo()).toBeTruthy();
            expect(bridge.undo()).toBeTruthy();

            // Unload o again; redo of setting metric_left = '=o' must also block.
            bridge.unloadCleanGlyphDocuments([pId], { ignorePeers: true });
            expect(bridge.hasResidentGlyphDocument(glyphDocumentId(oId))).toBe(
                false
            );

            problems.length = 0;
            expect(bridge.redo()).toBeNull();
            expect(problems).toHaveLength(1);
            expect(problems[0]).toMatchObject({
                kind: 'blocked',
                reason: 'document-not-loaded',
                historyAction: 'redo'
            });
            expect(problems[0].documentIds).toContain(glyphDocumentId(oId));
        } finally {
            bridge.destroy();
        }
    });

    test('CT-343: full-residency mode (!_sparseSession) is unaffected by sparse write-closure replay guards', () => {
        const fontJson = {
            upm: 1000,
            masters: [
                {
                    id: 'M1',
                    name: { dflt: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: {}
                }
            ],
            glyphs: [
                {
                    name: 'o',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'p',
                    leftMetricsKey: '=o',
                    format_specific: { metric_left: '=o' },
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ]
        };
        applyCloudOwnedData(fontJson);
        const bridge = new PatchSyncEngine('ct-343-full-residency');
        try {
            bridge.initFromJson(fontJson);
            const oId = fontJson.glyphs[0].id;
            const deps = buildFontDepsIndex(fontJson);
            bridge.depsDoc.transact(() => {
                writeFontDepsYMap(bridge.depsDoc.getMap('deps'), deps);
            });
            bridge._depsVersion += 1;

            bridge.recordChange(
                ['glyphs', 'o', 'layers', 'M1'],
                'width',
                500,
                560
            );
            // Even if a dependent shard is unloaded, full-residency mode
            // (!_sparseSession) does not apply sparse write-closure guards.
            expect(bridge.hasSparseWorkingSet()).toBe(false);
            bridge.unloadCleanGlyphDocuments([oId], { ignorePeers: true });

            const problems = [];
            bridge.onHistoryReplayProblem((problem) => problems.push(problem));

            expect(bridge.undo()).toBeTruthy();
            expect(problems).toHaveLength(0);
            expect(bridge.getDocView().glyphs[0].layers[0].width).toBe(500);
        } finally {
            bridge.destroy();
        }
    });

    test('CT-347: sparseWriteClosureIds closes forward prerequisites of both sources and reverse*(sources)', () => {
        const edges = {
            adieresis: { a: 'component', dieresiscomb: 'component' },
            adieresis_alt: { adieresis: 'component' }
        };

        // Editing or replaying a composite requires its upstream base & mark parts
        // as well as its downstream composite dependents.
        expect(
            sparseWriteClosureIds({ sourceIds: ['adieresis'], edges }).sort()
        ).toEqual(['a', 'adieresis_alt', 'dieresiscomb']);

        // Editing a base requires its downstream composites AND sibling parts
        // needed to rebuild those composites.
        expect(
            sparseWriteClosureIds({ sourceIds: ['a'], edges }).sort()
        ).toEqual(['adieresis', 'adieresis_alt', 'dieresiscomb']);
    });

    test('CT-347: sparse undo of retained adieresis while clean base/mark is unloaded is blocked without zeroing width', () => {
        const fontJson = {
            upm: 1000,
            masters: [
                {
                    id: 'M1',
                    name: { dflt: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: {}
                }
            ],
            glyphs: [
                {
                    name: 'a',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: [],
                            anchors: [{ name: 'top', x: 250, y: 500 }],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'dieresiscomb',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 0,
                            shapes: [],
                            anchors: [{ name: '_top', x: 100, y: 500 }],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'adieresis',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: [
                                {
                                    reference: 'a',
                                    transform: [1, 0, 0, 1, 0, 0]
                                },
                                {
                                    reference: 'dieresiscomb',
                                    transform: [1, 0, 0, 1, 150, 0]
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ]
        };
        applyCloudOwnedData(fontJson);
        const bridge = new PatchSyncEngine('ct-347-sparse-undo-adieresis');
        try {
            bridge.initFromJson(fontJson);
            const aId = fontJson.glyphs[0].id;
            const markId = fontJson.glyphs[1].id;
            const adieresisId = fontJson.glyphs[2].id;
            const deps = buildFontDepsIndex(fontJson);
            bridge.depsDoc.transact(() => {
                writeFontDepsYMap(bridge.depsDoc.getMap('deps'), deps);
            });
            bridge._depsVersion += 1;

            // Edit adieresis while all prerequisites are resident.
            bridge.recordChange(
                ['glyphs', 'adieresis', 'layers', 'M1'],
                'width',
                500,
                520
            );
            expect(bridge.getDocView().glyphs[2].layers[0].width).toBe(520);

            // Snapshot a and dieresiscomb, enter sparse mode retaining only adieresis,
            // and unload clean base/mark shards.
            const aState = Y.encodeStateAsUpdate(
                bridge._docForId(glyphDocumentId(aId))
            );
            const markState = Y.encodeStateAsUpdate(
                bridge._docForId(glyphDocumentId(markId))
            );
            bridge.beginSparseWorkingSet([adieresisId]);
            bridge.unloadCleanGlyphDocuments([adieresisId], {
                ignorePeers: true
            });
            expect(bridge.hasResidentGlyphDocument(glyphDocumentId(aId))).toBe(
                false
            );
            expect(
                bridge.hasResidentGlyphDocument(glyphDocumentId(markId))
            ).toBe(false);
            expect(
                bridge.hasResidentGlyphDocument(glyphDocumentId(adieresisId))
            ).toBe(true);

            const problems = [];
            bridge.onHistoryReplayProblem((problem) => problems.push(problem));

            // Undo of adieresis must be blocked (not corrupt adieresis width to 0).
            expect(bridge.undo()).toBeNull();
            expect(problems).toHaveLength(1);
            expect(problems[0]).toMatchObject({
                kind: 'blocked',
                reason: 'document-not-loaded',
                historyAction: 'undo'
            });
            expect(problems[0].documentIds).toEqual(
                expect.arrayContaining([
                    glyphDocumentId(aId),
                    glyphDocumentId(markId)
                ])
            );
            const adieresisAfterBlocked = bridge
                .getDocView()
                .glyphs.find((g) => g.name === 'adieresis');
            expect(adieresisAfterBlocked.layers[0].width).toBe(520);

            // Once both prerequisites are hydrated, undo succeeds cleanly.
            bridge.applySnapshotBytes([
                { documentId: glyphDocumentId(aId), bytes: aState },
                { documentId: glyphDocumentId(markId), bytes: markState }
            ]);
            expect(bridge.undo()).toBeTruthy();
            const adieresisAfterUndo = bridge
                .getDocView()
                .glyphs.find((g) => g.name === 'adieresis');
            expect(adieresisAfterUndo.layers[0].width).toBe(500);
        } finally {
            bridge.destroy();
        }
    });

    test('CT-347: sparse kerning edit and undo are blocked when automatic ligature a_v is resident but base a or v is unloaded', () => {
        const fontJson = {
            upm: 1000,
            masters: [
                {
                    id: 'M1',
                    name: { dflt: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: { 'a:v': 0 }
                }
            ],
            glyphs: [
                {
                    name: 'a',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'v',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 480,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'a_v',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 980,
                            shapes: [{ reference: 'a' }, { reference: 'v' }],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ]
        };
        applyCloudOwnedData(fontJson);
        const bridge = new PatchSyncEngine(
            'ct-347-sparse-kerning-resident-lig'
        );
        try {
            bridge.initFromJson(fontJson);
            const aId = fontJson.glyphs[0].id;
            const vId = fontJson.glyphs[1].id;
            const ligId = fontJson.glyphs[2].id;
            const deps = buildFontDepsIndex(fontJson);
            bridge.depsDoc.transact(() => {
                writeFontDepsYMap(bridge.depsDoc.getMap('deps'), deps);
            });
            bridge._depsVersion += 1;

            // Record kerning edit while all three glyphs are resident.
            bridge.recordChange(['masters', 0, 'kerning'], 'a:v', 0, -40);
            expect(bridge.getDocView().masters[0].kerning['a:v']).toBe(-40);

            // Snapshot a, enter sparse mode with a_v and v resident, and unload a.
            const aState = Y.encodeStateAsUpdate(
                bridge._docForId(glyphDocumentId(aId))
            );
            bridge.beginSparseWorkingSet([ligId, vId]);
            bridge.unloadCleanGlyphDocuments([ligId, vId], {
                ignorePeers: true
            });
            expect(
                bridge.hasResidentGlyphDocument(glyphDocumentId(ligId))
            ).toBe(true);
            expect(bridge.hasResidentGlyphDocument(glyphDocumentId(vId))).toBe(
                true
            );
            expect(bridge.hasResidentGlyphDocument(glyphDocumentId(aId))).toBe(
                false
            );
            expect(bridge.isSparseGlyphUnloaded('a')).toBe(true);
            expect(bridge.isSparseGlyphUnloaded('v')).toBe(false);
            expect(bridge.isSparseGlyphUnloaded('a_v')).toBe(false);

            // Direct blocker check reports missing base `a` even though `a_v` is resident.
            const kerningCheck = bridge._listSparseKerningWriteBlockerGlyphIds(
                ['masters', 0, 'kerning', 'a:v'],
                -40,
                -60
            );
            expect(kerningCheck.kind).toBe('kerning');
            expect(kerningCheck.blockerGlyphIds).toContain(aId);

            // New kerning edit is rejected while `a` is unloaded.
            expect(() =>
                bridge.recordChange(['masters', 0, 'kerning'], 'a:v', -40, -60)
            ).toThrow(/still (on the server|loading)/);

            // Undo of the earlier kerning edit is also blocked on missing `a`.
            const problems = [];
            bridge.onHistoryReplayProblem((problem) => problems.push(problem));
            expect(bridge.undo()).toBeNull();
            expect(problems).toHaveLength(1);
            expect(problems[0]).toMatchObject({
                kind: 'blocked',
                reason: 'document-not-loaded',
                historyAction: 'undo'
            });
            expect(problems[0].documentIds).toContain(glyphDocumentId(aId));
            expect(bridge.getDocView().masters[0].kerning['a:v']).toBe(-40);

            // Once `a` is hydrated, undo succeeds.
            bridge.applySnapshotBytes([
                { documentId: glyphDocumentId(aId), bytes: aState }
            ]);
            expect(bridge.isSparseGlyphUnloaded('a')).toBe(false);
            expect(bridge.undo()).toBeTruthy();
            expect(bridge.getDocView().masters[0].kerning['a:v']).toBe(0);
        } finally {
            bridge.destroy();
        }
    });

    test('CT-347: defense-in-depth rebuildAutomaticComposition leaves adieresis intact when component base is unloaded in sparse session', () => {
        const fontJson = {
            upm: 1000,
            masters: [
                {
                    id: 'M1',
                    name: { dflt: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: {}
                }
            ],
            glyphs: [
                {
                    name: 'a',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: [],
                            anchors: [{ name: 'top', x: 250, y: 500 }],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'dieresiscomb',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 0,
                            shapes: [],
                            anchors: [{ name: '_top', x: 100, y: 500 }],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'adieresis',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: [
                                {
                                    reference: 'a',
                                    transform: [1, 0, 0, 1, 0, 0]
                                },
                                {
                                    reference: 'dieresiscomb',
                                    transform: [1, 0, 0, 1, 150, 0]
                                }
                            ],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ]
        };
        applyCloudOwnedData(fontJson);
        const bridge = new PatchSyncEngine('ct-347-defense-in-depth-rebuild');
        const prevWindowEngine =
            typeof window !== 'undefined' ? window.patchSyncEngine : undefined;
        const prevGlobalEngine = globalThis.patchSyncEngine;
        try {
            bridge.initFromJson(fontJson);
            const aId = fontJson.glyphs[0].id;
            const adieresisId = fontJson.glyphs[2].id;

            // Enter sparse mode keeping adieresis resident and unloading `a`.
            bridge.beginSparseWorkingSet([adieresisId]);
            bridge.unloadCleanGlyphDocuments([adieresisId], {
                ignorePeers: true
            });
            expect(bridge.isSparseGlyphUnloaded('a')).toBe(true);

            if (typeof window !== 'undefined') {
                window.patchSyncEngine = bridge;
            }
            globalThis.patchSyncEngine = bridge;

            // Build a Font model matching the sparse in-memory JSON (where `a` is absent).
            const model = new Font(bridge.getDocView());
            const adieresisGlyph = model.findGlyph('adieresis');
            expect(adieresisGlyph).toBeTruthy();
            const drawing = adieresisGlyph.drawings[0];
            expect(drawing.width).toBe(500);
            expect(drawing.components[1].transform.translation).toEqual([
                150, 0
            ]);

            // Defense-in-depth: rebuildAutomaticComposition() must bail out
            // instead of collapsing width to 0 and zeroing translations.
            expect(drawing.rebuildAutomaticComposition()).toBe(false);
            expect(drawing.width).toBe(500);
            expect(drawing.components[1].transform.translation).toEqual([
                150, 0
            ]);
        } finally {
            if (typeof window !== 'undefined') {
                window.patchSyncEngine = prevWindowEngine;
            }
            globalThis.patchSyncEngine = prevGlobalEngine;
            bridge.destroy();
        }
    });

    test('CT-350: sparseReverseDependentIds returns reverse+(sourceIds) without forward prerequisites', () => {
        const edges = {
            c: { o: 'metrics-key' },
            e: { o: 'metrics-key' },
            a_v: { a: 'component', v: 'component' },
            a_v_alt: { a_v: 'component' }
        };

        // Shared upstream metrics ancestor `o` is NOT a reverse dependent of `c` or `e`.
        expect(sparseReverseDependentIds({ sourceIds: ['c'], edges })).toEqual(
            []
        );
        expect(sparseReverseDependentIds({ sourceIds: ['e'], edges })).toEqual(
            []
        );

        // Downstream dependents are followed transitively without pulling in sibling bases.
        expect(
            sparseReverseDependentIds({ sourceIds: ['a'], edges }).sort()
        ).toEqual(['a_v', 'a_v_alt']);
        expect(
            sparseReverseDependentIds({ sourceIds: ['v'], edges }).sort()
        ).toEqual(['a_v', 'a_v_alt']);
        expect(
            sparseReverseDependentIds({ sourceIds: ['a_v'], edges }).sort()
        ).toEqual(['a_v_alt']);
    });

    test('CT-350: kerning pairs sharing an upstream metrics ancestor are allowed, while affected ligatures and unloaded changed kern-group members are blocked', () => {
        const fontJson = {
            upm: 1000,
            first_kern_groups: { G_C: [], G_A: [] },
            second_kern_groups: {},
            masters: [
                {
                    id: 'M1',
                    name: { dflt: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: { 'c:e': 0, 'a:v': 0 }
                }
            ],
            glyphs: [
                {
                    name: 'o',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'c',
                    leftMetricsKey: '=o',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 480,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'e',
                    leftMetricsKey: '=o',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 490,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'a',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'v',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 480,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'a_v',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 980,
                            shapes: [{ reference: 'a' }, { reference: 'v' }],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ]
        };
        applyCloudOwnedData(fontJson);
        const bridge = new PatchSyncEngine('ct-350-kerning-reverse-deps');
        try {
            bridge.initFromJson(fontJson);
            const oId = fontJson.glyphs[0].id;
            const cId = fontJson.glyphs[1].id;
            const eId = fontJson.glyphs[2].id;
            const aId = fontJson.glyphs[3].id;
            const vId = fontJson.glyphs[4].id;
            const ligId = fontJson.glyphs[5].id;
            const deps = buildFontDepsIndex(fontJson);
            bridge.depsDoc.transact(() => {
                writeFontDepsYMap(bridge.depsDoc.getMap('deps'), deps);
            });
            bridge._depsVersion += 1;

            const aState = Y.encodeStateAsUpdate(
                bridge._docForId(glyphDocumentId(aId))
            );
            const ligState = Y.encodeStateAsUpdate(
                bridge._docForId(glyphDocumentId(ligId))
            );

            // Unload `o` and `a_v`, keeping `c`, `e`, `a`, `v` resident.
            bridge.beginSparseWorkingSet([cId, eId, aId, vId]);
            bridge.unloadCleanGlyphDocuments([cId, eId, aId, vId], {
                ignorePeers: true
            });
            expect(bridge.isSparseGlyphUnloaded('o')).toBe(true);
            expect(bridge.isSparseGlyphUnloaded('a_v')).toBe(true);

            // 1. Shared upstream metrics ancestor `o` must NOT block `c:e` kerning.
            expect(() =>
                bridge.recordChange(['masters', 0, 'kerning'], 'c:e', 0, -20)
            ).not.toThrow();
            expect(bridge.getDocView().masters[0].kerning['c:e']).toBe(-20);

            // 2. Shared upstream metrics ancestor `o` must NOT block `first_kern_groups` edit for `c`.
            expect(() =>
                bridge.recordChange(['first_kern_groups'], 'G_C', [], ['c'])
            ).not.toThrow();

            // 3. Actual affected ligature `a_v` (unloaded) MUST block `a:v` kerning.
            expect(() =>
                bridge.recordChange(['masters', 0, 'kerning'], 'a:v', 0, -30)
            ).toThrow(/still (on the server|loading)/);

            // 4. Hydrate `a_v` and unload `a`: changing `first_kern_groups` for unloaded `a`
            //    MUST be blocked on `a` (needed to rebuild resident `a_v`), not dropped.
            bridge.applySnapshotBytes([
                { documentId: glyphDocumentId(ligId), bytes: ligState }
            ]);
            bridge.beginSparseWorkingSet([cId, eId, vId, ligId]);
            bridge.unloadCleanGlyphDocuments([cId, eId, vId, ligId], {
                ignorePeers: true
            });
            expect(bridge.isSparseGlyphUnloaded('a')).toBe(true);
            expect(bridge.isSparseGlyphUnloaded('a_v')).toBe(false);

            const groupCheck = bridge._listSparseKerningWriteBlockerGlyphIds(
                ['first_kern_groups', 'G_A'],
                [],
                ['a']
            );
            expect(groupCheck.kind).toBe('kern-groups');
            expect(groupCheck.blockerGlyphIds).toContain(aId);
            expect(() =>
                bridge.recordChange(['first_kern_groups'], 'G_A', [], ['a'])
            ).toThrow(/still (on the server|loading)/);

            // Once `a` is hydrated, kern-group edit succeeds.
            bridge.applySnapshotBytes([
                { documentId: glyphDocumentId(aId), bytes: aState }
            ]);
            expect(() =>
                bridge.recordChange(['first_kern_groups'], 'G_A', [], ['a'])
            ).not.toThrow();
        } finally {
            bridge.destroy();
        }
    });

    test('CT-351: syncDrawingsFromJson, syncDrawingSnapshotsFromJson, syncGlyphsFromJson, syncGlyphFromJson, and applySyntheticChangeSet enforce sparse write closure', () => {
        const fontJson = {
            upm: 1000,
            masters: [
                {
                    id: 'M1',
                    name: { dflt: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: { 'a:v': 0 }
                }
            ],
            glyphs: [
                {
                    name: 'a',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 500,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'v',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 480,
                            shapes: [],
                            anchors: [],
                            guides: []
                        }
                    ]
                },
                {
                    name: 'a_v',
                    layers: [
                        {
                            id: 'M1',
                            master: { type: 'DefaultForMaster', master: 'M1' },
                            width: 980,
                            shapes: [{ reference: 'a' }, { reference: 'v' }],
                            anchors: [],
                            guides: []
                        }
                    ]
                }
            ]
        };
        applyCloudOwnedData(fontJson);
        const bridge = new PatchSyncEngine('ct-351-sparse-write-guards');
        try {
            bridge.initFromJson(fontJson);
            const aId = fontJson.glyphs[0].id;
            const vId = fontJson.glyphs[1].id;
            const ligId = fontJson.glyphs[2].id;
            const deps = buildFontDepsIndex(fontJson);
            bridge.depsDoc.transact(() => {
                writeFontDepsYMap(bridge.depsDoc.getMap('deps'), deps);
            });
            bridge._depsVersion += 1;

            const ligState = Y.encodeStateAsUpdate(
                bridge._docForId(glyphDocumentId(ligId))
            );

            // Enter sparse mode with `a` and `v` resident, `a_v` unloaded.
            bridge.beginSparseWorkingSet([aId, vId]);
            bridge.unloadCleanGlyphDocuments([aId, vId], {
                ignorePeers: true
            });
            expect(bridge.isSparseGlyphUnloaded('a_v')).toBe(true);

            // Mutate in-memory drawing width for JSON sync tests.
            const aGlyph = bridge
                .getDocView()
                .glyphs.find((g) => g.name === 'a');
            const mutatedDrawing = { ...aGlyph.layers[0], width: 540 };
            aGlyph.layers[0].width = 540;

            expect(() =>
                bridge.syncDrawingsFromJson(
                    [{ glyphName: 'a', layerId: 'M1' }],
                    'edit a',
                    undefined,
                    undefined,
                    null,
                    undefined,
                    null,
                    'canvas-outline',
                    'outline'
                )
            ).toThrow(/still (on the server|loading)/);

            expect(() =>
                bridge.syncDrawingSnapshotsFromJson(
                    [
                        {
                            glyphName: 'a',
                            layerId: 'M1',
                            drawingJson: mutatedDrawing
                        }
                    ],
                    'edit a',
                    undefined,
                    undefined,
                    null,
                    undefined,
                    null,
                    'canvas-outline',
                    'outline'
                )
            ).toThrow(/still (on the server|loading)/);

            expect(() =>
                bridge.syncGlyphsFromJson(
                    ['a'],
                    'edit a',
                    undefined,
                    undefined,
                    'M1',
                    null,
                    undefined,
                    null,
                    'canvas-outline',
                    'outline'
                )
            ).toThrow(/still (on the server|loading)/);

            expect(() =>
                bridge.syncGlyphFromJson(
                    'a',
                    'edit a',
                    undefined,
                    undefined,
                    null,
                    null,
                    undefined,
                    null,
                    'canvas-outline',
                    'outline'
                )
            ).toThrow(/still (on the server|loading)/);

            expect(() =>
                bridge.applySyntheticChangeSet(
                    'python edit a',
                    [
                        {
                            op: 'set',
                            path: ['glyphs', 'a', 'layers', 'M1', 'width'],
                            oldValue: 500,
                            newValue: 540
                        }
                    ],
                    {
                        compileChangeSource: 'python',
                        compileEditType: 'outline'
                    }
                )
            ).toThrow(/still (on the server|loading)/);

            expect(() =>
                bridge.applySyntheticChangeSet(
                    'python kerning a:v',
                    [
                        {
                            op: 'set',
                            path: ['masters', 0, 'kerning', 'a:v'],
                            oldValue: 0,
                            newValue: -25
                        }
                    ],
                    {
                        compileChangeSource: 'python',
                        compileEditType: 'kerning-value'
                    }
                )
            ).toThrow(/still (on the server|loading)/);

            // Once `a_v` is hydrated, all of these succeed cleanly.
            bridge.applySnapshotBytes([
                { documentId: glyphDocumentId(ligId), bytes: ligState }
            ]);
            expect(() =>
                bridge.syncGlyphFromJson(
                    'a',
                    'edit a',
                    undefined,
                    undefined,
                    'M1',
                    null,
                    undefined,
                    null,
                    'canvas-outline',
                    'outline'
                )
            ).not.toThrow();
            expect(() =>
                bridge.applySyntheticChangeSet(
                    'python kerning a:v',
                    [
                        {
                            op: 'set',
                            path: ['masters', 0, 'kerning', 'a:v'],
                            oldValue: 0,
                            newValue: -25
                        }
                    ],
                    {
                        compileChangeSource: 'python',
                        compileEditType: 'kerning-value'
                    }
                )
            ).not.toThrow();
        } finally {
            bridge.destroy();
        }
    });
});
