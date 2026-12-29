const fontManager = require('../js/font-manager').default;

describe('FontManager sparse hydration', () => {
    const previousBridge = window.patchSyncEngine;

    afterEach(() => {
        window.patchSyncEngine = previousBridge;
    });

    test('treats an empty glyph array with a live catalog as sparse', () => {
        window.patchSyncEngine = undefined;
        const residency = fontManager.getGlyphResidency.call({
            getHydratedGlyphNames() {
                return [];
            },
            currentFont: {
                fontModel: { glyphs: [] },
                babelfontData: {
                    glyphCatalog: {
                        a: { glyphId: 'a', name: 'a', deleted: false },
                        gone: { glyphId: 'gone', name: 'gone', deleted: true }
                    }
                }
            }
        });
        expect(residency).toEqual({ resident: 0, total: 1 });
    });

    test('is not sparse when every live catalog glyph is hydrated', () => {
        window.patchSyncEngine = undefined;
        const residency = fontManager.getGlyphResidency.call({
            getHydratedGlyphNames() {
                return ['a'];
            },
            currentFont: {
                fontModel: { glyphs: [{ name: 'a' }] },
                babelfontData: {
                    glyphCatalog: {
                        a: { glyphId: 'a', name: 'a', deleted: false }
                    }
                }
            }
        });
        expect(residency).toEqual({ resident: 1, total: 1 });
    });

    test('deriveSubsetGlyphsFromText includes catalog cmap glyphs that are not hydrated yet', () => {
        const names = fontManager.deriveSubsetGlyphsFromText.call(
            {
                currentFont: {
                    fontModel: {
                        findGlyph(name) {
                            return name === '.notdef'
                                ? { name: '.notdef' }
                                : null;
                        },
                        findGlyphByCodepoint() {
                            return null;
                        }
                    },
                    babelfontData: {
                        glyphCatalog: {
                            'id-a': { glyphId: 'id-a', name: 'a' },
                            'id-adi': { glyphId: 'id-adi', name: 'adieresis' },
                            'id-comb': {
                                glyphId: 'id-comb',
                                name: 'dieresiscomb'
                            }
                        },
                        codepointIndex: {
                            97: ['id-a'],
                            228: ['id-adi'],
                            776: ['id-comb']
                        },
                        features: {
                            features: [
                                ['ccmp', 'sub a dieresiscomb by adieresis;']
                            ]
                        }
                    }
                }
            },
            'ä'
        );
        expect(names).toEqual(expect.arrayContaining(['adieresis']));
    });

    test('deriveSubsetGlyphsFromText includes .notdef when a mapped glyph has exported === false', () => {
        const names = fontManager.deriveSubsetGlyphsFromText.call(
            {
                currentFont: {
                    fontModel: {
                        findGlyph(name) {
                            return name === '.notdef'
                                ? { name: '.notdef', exported: true }
                                : null;
                        },
                        findGlyphByCodepoint(cp) {
                            if (cp === 112) {
                                return { name: 'p', exported: false };
                            }
                            if (cp === 113) {
                                return { name: 'q', exported: true };
                            }
                            return null;
                        }
                    }
                }
            },
            'pq'
        );
        expect(names).toEqual(['p', '.notdef', 'q']);
    });

    test('needsEditingCompileForText is true when a hydrated cmap glyph is missing from the compiled snapshot', () => {
        const needs = fontManager.needsEditingCompileForText.call(
            {
                deriveSubsetGlyphsFromText() {
                    return ['.notdef', 'a', 'adieresis'];
                },
                constrainSubsetToHydratedGlyphs(names) {
                    return names.filter((name) => name !== '.notdef');
                },
                getEditingSubsetSnapshot() {
                    return ['a', '.notdef'];
                }
            },
            'hä'
        );
        expect(needs).toBe(true);
    });

    test('needsEditingCompileForText is true while catalog-mapped names are not hydrated yet', () => {
        const needs = fontManager.needsEditingCompileForText.call(
            {
                deriveSubsetGlyphsFromText() {
                    return ['.notdef', 'a', 'adieresis'];
                },
                constrainSubsetToHydratedGlyphs() {
                    return ['a', '.notdef'];
                },
                getEditingSubsetSnapshot() {
                    return ['a', '.notdef'];
                }
            },
            'hä'
        );
        expect(needs).toBe(true);
    });

    test('needsEditingCompileForText is false when the compiled snapshot already has the constrained subset', () => {
        const needs = fontManager.needsEditingCompileForText.call(
            {
                deriveSubsetGlyphsFromText() {
                    return ['.notdef', 'a', 'adieresis'];
                },
                constrainSubsetToHydratedGlyphs(names) {
                    return names.filter((name) => name !== '.notdef');
                },
                getEditingSubsetSnapshot() {
                    return ['a', 'adieresis'];
                }
            },
            'hä'
        );
        expect(needs).toBe(false);
    });

    test('ensureSparseHydrationForCompile passes typed text and current glyph names', async () => {
        const plugin = {
            activeAssetId: 'asset-1',
            ensureSparseHydration: jest.fn(async () => ['adieresis'])
        };
        window.cloudPlugin = plugin;
        await fontManager.ensureSparseHydrationForCompile.call({
            _ensureSparseHydrationForCompileFast:
                fontManager._ensureSparseHydrationForCompileFast,
            unwrapAuthoringGlyphName: fontManager.unwrapAuthoringGlyphName,
            createSessionFence: () => () => false,
            isHydrationSparse() {
                return true;
            },
            resolveEditingTextForCompile() {
                return 'ä';
            },
            getLiveVisibleGlyphNames() {
                return [];
            }
        });
        expect(plugin.ensureSparseHydration).toHaveBeenCalledWith({
            text: 'ä',
            glyphNames: [],
            purpose: 'ui'
        });
    });

    test('needsEditingCompileForText is false when an unexported glyph is absent from editingFontNameToGid', () => {
        const previousCanvas = window.glyphCanvas;
        window.glyphCanvas = {
            textRunEditor: {
                editingFontNameToGid: new Map([
                    ['.notdef', 0],
                    ['q', 1]
                ])
            }
        };
        try {
            const needs = fontManager.needsEditingCompileForText.call(
                {
                    currentFont: {
                        fontModel: {
                            findGlyph(name) {
                                if (name === 'p') {
                                    return { name: 'p', exported: false };
                                }
                                if (name === 'q') {
                                    return { name: 'q', exported: true };
                                }
                                return { name: '.notdef', exported: true };
                            }
                        }
                    },
                    deriveSubsetGlyphsFromText() {
                        return ['p', '.notdef', 'q'];
                    },
                    constrainSubsetToHydratedGlyphs(names) {
                        return names;
                    },
                    getEditingSubsetSnapshot() {
                        return ['p', '.notdef', 'q'];
                    }
                },
                'pq'
            );
            expect(needs).toBe(false);
        } finally {
            window.glyphCanvas = previousCanvas;
        }
    });

    test('ensureSparseHydrationForCompile reuses coverage across recompileEditingFont and compileEditingFont subset calls', async () => {
        const plugin = {
            activeAssetId: 'asset-1',
            ensureSparseHydration: jest.fn(async () => ['a', 'p', 'q'])
        };
        window.cloudPlugin = plugin;
        const host = {
            currentFont: { documentState: { changeVersion: 7 } },
            _sparseHydrationState: { kind: 'idle' },
            _ensureSparseHydrationForCompileFast:
                fontManager._ensureSparseHydrationForCompileFast,
            unwrapAuthoringGlyphName: fontManager.unwrapAuthoringGlyphName,
            createSessionFence: () => () => false,
            isHydrationSparse() {
                return true;
            },
            resolveEditingTextForCompile() {
                return 'apq';
            },
            getLiveVisibleGlyphNames() {
                return ['a', 'p', 'q'];
            }
        };

        // Simulates recompileEditingFont() calling ensureSparseHydrationForCompile()
        // without explicitGlyphNames, immediately followed by compileEditingFont()
        // passing the same subset explicitly (and in different order).
        await fontManager.ensureSparseHydrationForCompile.call(host);
        await fontManager.ensureSparseHydrationForCompile.call(host, 'apq', [
            'q',
            'a',
            'p'
        ]);
        await fontManager.ensureSparseHydrationForCompile.call(host, 'apq', [
            'a',
            'p'
        ]);

        expect(plugin.ensureSparseHydration).toHaveBeenCalledTimes(1);
    });

    test('FG-1: invalidateSparseHydrationCoverage clears cached coverage and non-resident sparse glyphs bypass early return', async () => {
        const resident = new Set(['a', 'p', 'q']);
        const plugin = {
            activeAssetId: 'asset-1',
            ensureSparseHydration: jest.fn(async (req) => {
                for (const name of req.glyphNames || []) {
                    resident.add(name);
                }
                return [...resident];
            })
        };
        const previousBridge = window.patchSyncEngine;
        window.cloudPlugin = plugin;
        window.patchSyncEngine = {
            hasSparseWorkingSet: () => true,
            isSparseWorkingGlyphName: (name) => resident.has(name)
        };
        const host = {
            currentFont: { documentState: { changeVersion: 9 } },
            _sparseHydrationState: { kind: 'idle' },
            _ensureSparseHydrationForCompileFast:
                fontManager._ensureSparseHydrationForCompileFast,
            unwrapAuthoringGlyphName: fontManager.unwrapAuthoringGlyphName,
            createSessionFence: () => () => false,
            resetSparseHydrationState: fontManager.resetSparseHydrationState,
            invalidateSparseHydrationCoverage:
                fontManager.invalidateSparseHydrationCoverage,
            isHydrationSparse() {
                return true;
            },
            resolveEditingTextForCompile() {
                return 'apq';
            },
            getLiveVisibleGlyphNames() {
                return ['a', 'p', 'q'];
            }
        };

        try {
            await fontManager.ensureSparseHydrationForCompile.call(host);
            expect(plugin.ensureSparseHydration).toHaveBeenCalledTimes(1);

            // Second call with all glyphs still resident hits coverage cache.
            await fontManager.ensureSparseHydrationForCompile.call(host);
            expect(plugin.ensureSparseHydration).toHaveBeenCalledTimes(1);

            // Unloading a glyph in patchSyncEngine must bypass stale coverage.
            resident.delete('p');
            await fontManager.ensureSparseHydrationForCompile.call(host);
            expect(plugin.ensureSparseHydration).toHaveBeenCalledTimes(2);

            // Explicit invalidation also forces re-hydration on next compile.
            host.invalidateSparseHydrationCoverage();
            await fontManager.ensureSparseHydrationForCompile.call(host);
            expect(plugin.ensureSparseHydration).toHaveBeenCalledTimes(3);
        } finally {
            window.patchSyncEngine = previousBridge;
        }
    });
});
