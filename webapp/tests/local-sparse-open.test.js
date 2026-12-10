/**
 * Unit tests for Phase 6B Local Sparse / Streaming Font Open:
 * - Empty-reference component sanitization (IBM Plex Sans KR crash fix)
 * - Local sparse bootstrap & working-set dependency closure
 * - PatchSyncEngine.seedFontDepsFromIndex + hydrateLocalGlyphsFromWorker
 */

const {
    LOCAL_SPARSE_GLYPH_THRESHOLD,
    LocalSparseHydrator,
    sanitizeGlyphEmptyReferenceComponents,
    buildLocalSparseBootstrap,
    computeLocalWorkingSetNames
} = require('../js/local-sparse-hydrator.ts');
const { fontCompilation } = require('../js/font-compilation.ts');
const { PatchSyncEngine } = require('../js/patch-sync-engine.ts');
const {
    sparseWriteClosureIds
} = require('../js/filesystem-plugins/cloud-font-deps.ts');

function makeMinimalCoreFont(glyphOrder) {
    return {
        upm: 1000,
        version: [1, 0],
        axes: [],
        masters: [{ id: 'm1', name: { dflt: 'Regular' }, location: {} }],
        glyphs: [],
        glyph_order: glyphOrder,
        format_specific: {}
    };
}

function makeSparseResult(catalogEntries) {
    const glyphOrder = catalogEntries.map((e) => e.name);
    return {
        filename: 'TestCJK.glyphs',
        coreFontJson: JSON.stringify(makeMinimalCoreFont(glyphOrder)),
        glyphOrder,
        glyphCatalog: catalogEntries
    };
}

describe('Local sparse font open & hydration', () => {
    test('sanitizeGlyphEmptyReferenceComponents drops empty/missing references and preserves valid shapes', () => {
        const glyph = {
            name: 'uniAC00',
            layers: [
                {
                    id: 'l1',
                    width: 1000,
                    shapes: [
                        {
                            id: 'f11729bb-cddd-4765-9d3d-595d351d632e',
                            reference: ''
                        },
                        {
                            id: 'bad-whitespace',
                            reference: '   '
                        },
                        {
                            id: 'good-comp',
                            reference: 'uni1100',
                            transform: [1, 0, 0, 1, 0, 0]
                        },
                        {
                            id: 'good-path',
                            nodes: [
                                { x: 0, y: 0, nodetype: 'Line' },
                                { x: 100, y: 0, nodetype: 'Line' }
                            ],
                            closed: true
                        }
                    ]
                }
            ]
        };

        const result = sanitizeGlyphEmptyReferenceComponents(glyph);
        expect(result).toBe(glyph);
        expect(glyph.layers[0].shapes).toHaveLength(2);
        expect(glyph.layers[0].shapes[0].reference).toBe('uni1100');
        expect(glyph.layers[0].shapes[1].nodes).toHaveLength(2);
    });

    test('buildLocalSparseBootstrap and computeLocalWorkingSetNames compute component & metrics closure', () => {
        const entries = [
            {
                name: '.notdef',
                codepoints: [],
                category: 'Base',
                exported: true,
                component_deps: [],
                metrics_deps: []
            },
            {
                name: 'A',
                codepoints: [65],
                category: 'Base',
                exported: true,
                component_deps: [],
                metrics_deps: []
            },
            {
                name: 'acutecomb',
                codepoints: [769],
                category: 'Mark',
                exported: true,
                component_deps: [],
                metrics_deps: []
            },
            {
                name: 'Aacute',
                codepoints: [193],
                category: 'Base',
                exported: true,
                component_deps: ['A', 'acutecomb'],
                metrics_deps: ['A']
            },
            {
                name: 'E',
                codepoints: [69],
                category: 'Base',
                exported: true,
                component_deps: [],
                metrics_deps: []
            },
            {
                name: 'Eacute',
                codepoints: [201],
                category: 'Base',
                exported: true,
                component_deps: ['E', 'acutecomb'],
                metrics_deps: ['E']
            },
            {
                name: 'B',
                codepoints: [66],
                category: 'Base',
                exported: true,
                component_deps: [],
                metrics_deps: []
            }
        ];

        // Small font (< threshold) is marked non-sparse
        const smallBootstrap = buildLocalSparseBootstrap(
            makeSparseResult(entries)
        );
        expect(smallBootstrap.isSparse).toBe(false);
        expect(smallBootstrap.glyphOrder).toEqual([
            '.notdef',
            'A',
            'acutecomb',
            'Aacute',
            'E',
            'Eacute',
            'B'
        ]);

        // fontDeps.edges must be oriented forward (dependent -> component/base)
        // so sparseWriteClosureIds walks reverse dependents accurately.
        const idA = smallBootstrap.glyphIdByName.get('A');
        const idAcutecomb = smallBootstrap.glyphIdByName.get('acutecomb');
        const idAacute = smallBootstrap.glyphIdByName.get('Aacute');
        const idE = smallBootstrap.glyphIdByName.get('E');
        const idEacute = smallBootstrap.glyphIdByName.get('Eacute');
        const idB = smallBootstrap.glyphIdByName.get('B');
        expect(smallBootstrap.fontDeps.edges[idAacute]?.[idA]).toBe('both');
        expect(smallBootstrap.fontDeps.edges[idAacute]?.[idAcutecomb]).toBe(
            'component'
        );
        expect(smallBootstrap.fontDeps.edges[idA]).toBeUndefined();
        expect(smallBootstrap.fontDeps.edges[idAcutecomb]).toBeUndefined();

        const writeClosureA = sparseWriteClosureIds({
            sourceIds: [idA],
            edges: smallBootstrap.fontDeps.edges
        });
        expect(writeClosureA).toEqual(
            expect.arrayContaining([idAacute, idAcutecomb])
        );
        expect(writeClosureA).not.toContain(idE);
        expect(writeClosureA).not.toContain(idEacute);
        expect(writeClosureA).not.toContain(idB);

        // Typing 'Á' (Aacute) pulls in forward component/metrics deps (A, acutecomb)
        const forwardSet = computeLocalWorkingSetNames(
            smallBootstrap,
            [],
            'Á',
            false
        );
        expect(forwardSet).toEqual(
            expect.arrayContaining(['.notdef', 'Aacute', 'A', 'acutecomb'])
        );
        expect(forwardSet).not.toContain('B');
        expect(forwardSet).not.toContain('Eacute');

        // With reverse deps enabled, selecting 'A' pulls in composite 'Aacute' and
        // its forward dep 'acutecomb', but MUST NOT bounce back from 'acutecomb'
        // into unrelated composites like 'Eacute' (prevents whole-font graph flood).
        const reverseSet = computeLocalWorkingSetNames(
            smallBootstrap,
            ['A'],
            '',
            true
        );
        expect(reverseSet).toEqual(
            expect.arrayContaining(['.notdef', 'A', 'Aacute', 'acutecomb'])
        );
        expect(reverseSet).not.toContain('B');
        expect(reverseSet).not.toContain('Eacute');
        expect(reverseSet).not.toContain('E');

        // Large font (>= threshold) is marked sparse
        const manyEntries = [...entries];
        for (let i = entries.length; i < LOCAL_SPARSE_GLYPH_THRESHOLD; i++) {
            manyEntries.push({
                name: `g${i}`,
                codepoints: [],
                category: 'Base',
                exported: true,
                component_deps: [],
                metrics_deps: []
            });
        }
        const largeBootstrap = buildLocalSparseBootstrap(
            makeSparseResult(manyEntries)
        );
        expect(largeBootstrap.isSparse).toBe(true);
        expect(largeBootstrap.glyphIdByName.size).toBe(
            LOCAL_SPARSE_GLYPH_THRESHOLD
        );
    });

    test('PatchSyncEngine.seedFontDepsFromIndex + hydrateLocalGlyphsFromWorker hydrates without emitting edits', () => {
        const bootstrap = buildLocalSparseBootstrap(
            makeSparseResult([
                {
                    name: 'A',
                    codepoints: [65],
                    category: 'Base',
                    exported: true,
                    component_deps: [],
                    metrics_deps: []
                },
                {
                    name: 'Aacute',
                    codepoints: [193],
                    category: 'Base',
                    exported: true,
                    component_deps: ['A'],
                    metrics_deps: ['A']
                }
            ])
        );

        const idA = bootstrap.glyphIdByName.get('A');
        const idAacute = bootstrap.glyphIdByName.get('Aacute');
        expect(idA).toBeTruthy();
        expect(idAacute).toBeTruthy();

        const coreData = {
            ...bootstrap.coreData,
            glyphs: [
                {
                    id: idA,
                    name: 'A',
                    codepoints: [65],
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-a',
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            width: 600,
                            shapes: []
                        }
                    ]
                }
            ]
        };

        const emittedPackets = [];
        const engine = new PatchSyncEngine();
        engine.onEditPacket = (packet) => emittedPackets.push(packet);
        engine.initFromJson(coreData);
        engine.seedFontDepsFromIndex(bootstrap.fontDeps);
        engine.beginSparseWorkingSet([idA]);

        expect(engine.isSparseWorkingGlyphName('A')).toBe(true);
        expect(engine.isSparseWorkingGlyphName('Aacute')).toBe(false);

        const encodedShards = engine.hydrateLocalGlyphsFromWorker([
            {
                glyphId: idAacute,
                glyphName: 'Aacute',
                glyphJson: {
                    id: idAacute,
                    name: 'Aacute',
                    codepoints: [193],
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'layer-aacute',
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            width: 600,
                            shapes: [
                                { id: 'bad-empty', reference: '' },
                                {
                                    id: 'good-ref',
                                    reference: 'A',
                                    transform: [1, 0, 0, 1, 0, 0]
                                }
                            ]
                        }
                    ]
                }
            }
        ]);

        expect(encodedShards.map((s) => s.documentId)).toEqual([
            `glyph:${idAacute}`
        ]);
        expect(engine.isSparseWorkingGlyphName('Aacute')).toBe(true);
        expect(emittedPackets).toHaveLength(0);

        const fontJson = engine.getFontJsonSnapshot();
        const hydratedGlyph = fontJson.glyphs.find((g) => g.name === 'Aacute');
        expect(hydratedGlyph).toBeDefined();
        expect(hydratedGlyph.layers[0].shapes).toHaveLength(1);
        expect(hydratedGlyph.layers[0].shapes[0].reference).toBe('A');

        const docSet = engine.encodeDocumentSet();
        expect(
            docSet.some((shard) => shard.documentId === `glyph:${idAacute}`)
        ).toBe(true);
    });

    test('PatchSyncEngine.initFromJson sanitizes empty-reference components on monolithic open', () => {
        const fontData = {
            ...makeMinimalCoreFont(['uniAC00']),
            glyphs: [
                {
                    id: 'g-ac00',
                    name: 'uniAC00',
                    codepoints: [0xac00],
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'l1',
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            width: 1000,
                            shapes: [
                                {
                                    id: 'f11729bb-cddd-4765-9d3d-595d351d632e',
                                    reference: ''
                                }
                            ]
                        }
                    ]
                }
            ]
        };

        const engine = new PatchSyncEngine();
        expect(() => engine.initFromJson(fontData)).not.toThrow();
        const fontJson = engine.getFontJsonSnapshot();
        expect(fontJson.glyphs[0].layers[0].shapes).toHaveLength(0);
    });

    test('listSparseKerningWriteBlockers returns unhydrated ligature names for LTR/RTL kerning pairs', () => {
        const entries = [
            {
                name: '.notdef',
                codepoints: [],
                category: 'Base',
                exported: true,
                component_deps: [],
                metrics_deps: []
            },
            {
                name: 'lam',
                codepoints: [0x0644],
                category: 'Base',
                exported: true,
                component_deps: [],
                metrics_deps: []
            },
            {
                name: 'alef',
                codepoints: [0x0627],
                category: 'Base',
                exported: true,
                component_deps: [],
                metrics_deps: []
            },
            {
                name: 'lam_alef',
                codepoints: [],
                category: 'Ligature',
                exported: true,
                component_deps: ['lam', 'alef'],
                metrics_deps: []
            }
        ];

        const bootstrap = buildLocalSparseBootstrap(makeSparseResult(entries));
        const idNotdef = bootstrap.glyphIdByName.get('.notdef');
        const idLam = bootstrap.glyphIdByName.get('lam');
        const idAlef = bootstrap.glyphIdByName.get('alef');
        const idLamAlef = bootstrap.glyphIdByName.get('lam_alef');

        const engine = new PatchSyncEngine();
        engine.initFromJson({
            ...bootstrap.coreData,
            glyphs: [
                {
                    id: idNotdef,
                    name: '.notdef',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'l-notdef',
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            width: 500,
                            shapes: []
                        }
                    ]
                },
                {
                    id: idLam,
                    name: 'lam',
                    codepoints: [0x0644],
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'l-lam',
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            width: 400,
                            shapes: []
                        }
                    ]
                },
                {
                    id: idAlef,
                    name: 'alef',
                    codepoints: [0x0627],
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'l-alef',
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            width: 300,
                            shapes: []
                        }
                    ]
                }
            ]
        });
        engine.seedFontDepsFromIndex(bootstrap.fontDeps);
        engine.beginSparseWorkingSet([idNotdef, idLam, idAlef]);

        expect(
            engine.listSparseKerningWriteBlockers('m1', 'lam', 'alef', true)
        ).toEqual(['lam_alef']);
        expect(
            engine.listSparseKerningWriteBlockers('m1', 'lam', 'alef', false)
        ).toEqual(['lam_alef']);

        engine.hydrateLocalGlyphsFromWorker([
            {
                glyphId: idLamAlef,
                glyphName: 'lam_alef',
                glyphJson: {
                    id: idLamAlef,
                    name: 'lam_alef',
                    category: 'Ligature',
                    exported: true,
                    layers: [
                        {
                            id: 'l-la',
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            width: 700,
                            shapes: []
                        }
                    ]
                }
            }
        ]);

        expect(
            engine.listSparseKerningWriteBlockers('m1', 'lam', 'alef', true)
        ).toEqual([]);
        engine.destroy();
    });

    test('LocalSparseHydrator relays newly hydrated shards and sparse residency to linked windows', async () => {
        const entries = [
            {
                name: '.notdef',
                codepoints: [],
                category: 'Base',
                exported: true,
                component_deps: [],
                metrics_deps: []
            },
            {
                name: 'A',
                codepoints: [65],
                category: 'Base',
                exported: true,
                component_deps: [],
                metrics_deps: []
            },
            {
                name: 'B',
                codepoints: [66],
                category: 'Base',
                exported: true,
                component_deps: [],
                metrics_deps: []
            }
        ];

        const bootstrap = buildLocalSparseBootstrap(makeSparseResult(entries));
        bootstrap.isSparse = true;
        const idNotdef = bootstrap.glyphIdByName.get('.notdef');
        const idA = bootstrap.glyphIdByName.get('A');
        const idB = bootstrap.glyphIdByName.get('B');

        const engine = new PatchSyncEngine();
        engine.initFromJson({
            ...bootstrap.coreData,
            glyphs: [
                {
                    id: idNotdef,
                    name: '.notdef',
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'l-notdef',
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            width: 500,
                            shapes: []
                        }
                    ]
                },
                {
                    id: idA,
                    name: 'A',
                    codepoints: [65],
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'l-a',
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            width: 600,
                            shapes: []
                        }
                    ]
                }
            ]
        });
        engine.seedFontDepsFromIndex(bootstrap.fontDeps);
        engine.beginSparseWorkingSet([idNotdef, idA]);

        const prevEngine = window.patchSyncEngine;
        const prevWindowSync = window.windowSync;
        const broadcastDocumentCatchUpBatch = jest.fn();
        const broadcastSparseResidency = jest.fn();
        window.patchSyncEngine = engine;
        window.windowSync = {
            broadcastDocumentCatchUpBatch,
            broadcastSparseResidency
        };

        const requestSpy = jest
            .spyOn(fontCompilation, 'requestGlyphsJsonBatch')
            .mockResolvedValue([
                {
                    name: 'B',
                    codepoints: [66],
                    category: 'Base',
                    exported: true,
                    layers: [
                        {
                            id: 'l-b',
                            master: { type: 'DefaultForMaster', master: 'm1' },
                            width: 550,
                            shapes: []
                        }
                    ]
                }
            ]);
        const replaceSpy = jest
            .spyOn(fontCompilation, 'replaceWorkerDocuments')
            .mockResolvedValue(undefined);

        try {
            const hydrator = new LocalSparseHydrator(bootstrap);
            const hydrated = await hydrator.ensureHydrated({
                glyphNames: ['B']
            });
            expect(hydrated).toEqual(['B']);
            expect(replaceSpy).toHaveBeenCalledTimes(1);
            expect(broadcastDocumentCatchUpBatch).toHaveBeenCalledTimes(1);
            expect(broadcastDocumentCatchUpBatch.mock.calls[0][0]).toEqual([
                expect.objectContaining({
                    documentId: `glyph:${idB}`,
                    update: expect.any(Uint8Array)
                })
            ]);
            expect(broadcastSparseResidency).toHaveBeenCalledWith({
                sparse: true,
                workingGlyphIds: expect.arrayContaining([idNotdef, idA, idB]),
                residentGlyphIds: expect.arrayContaining([idNotdef, idA, idB]),
                previewOnly: false
            });
        } finally {
            requestSpy.mockRestore();
            replaceSpy.mockRestore();
            window.patchSyncEngine = prevEngine;
            window.windowSync = prevWindowSync;
            engine.destroy();
        }
    });
});
