const {
    computeDrawingRecompositionClosure,
    deriveEditKindsFromChangeLogEntries,
    deriveEditKindsFromOperations
} = require('../js/recomposition-closure');

describe('deriveEditKindsFromOperations / deriveEditKindsFromChangeLogEntries', () => {
    test('recognizes keyed drawing child maps (nodePositionsById, shapeDataById, shapeOrder, anchorsById, anchorOrder)', () => {
        expect([
            ...deriveEditKindsFromChangeLogEntries([
                {
                    path: 'glyphs.o:layers.M1:nodePositionsById.n1',
                    compileEditType: null
                }
            ])
        ]).toEqual(['outline']);

        expect([
            ...deriveEditKindsFromOperations([
                {
                    path: ['glyphs', 'o', 'layers', 'M1', 'shapeDataById', 's1']
                }
            ])
        ]).toEqual(['outline', 'component']);

        expect([
            ...deriveEditKindsFromOperations([
                {
                    path: ['glyphs', 'o', 'layers', 'M1', 'shapeOrder', 0]
                }
            ])
        ]).toEqual(['outline', 'component']);

        expect([
            ...deriveEditKindsFromOperations([
                {
                    path: ['glyphs', 'o', 'layers', 'M1', 'anchorsById', 'a1']
                }
            ])
        ]).toEqual(['anchor']);

        expect([
            ...deriveEditKindsFromOperations([
                {
                    path: ['glyphs', 'o', 'layers', 'M1', 'anchorOrder', 0]
                }
            ])
        ]).toEqual(['anchor']);
    });

    test('computeDrawingRecompositionClosure resolves dependent targets across all stations for multi-drawing sourceTargets', () => {
        const makeDrawing = (id, stationKey, auto = false) => ({
            id,
            stationKey,
            isAutomaticAlignedDrawing: () => auto,
            getMatchingDrawingOnGlyph: (glyphName) =>
                glyphs[glyphName]?.drawings.find(
                    (d) => d.stationKey === stationKey
                ) ?? null
        });
        const glyphs = {
            A: {
                name: 'A',
                drawings: [
                    makeDrawing('A-m1', 'm1', false),
                    makeDrawing('A-m2', 'm2', false)
                ]
            },
            Aacute: {
                name: 'Aacute',
                drawings: [
                    makeDrawing('Aacute-m1', 'm1', true),
                    makeDrawing('Aacute-m2', 'm2', true)
                ]
            },
            n: {
                name: 'n',
                drawings: [
                    makeDrawing('n-m1', 'm1', false),
                    makeDrawing('n-m2', 'm2', false)
                ]
            }
        };
        for (const glyph of Object.values(glyphs)) {
            glyph.findDrawingById = (id) =>
                glyph.drawings.find((d) => d.id === id) ?? null;
        }
        let seenPreferredDrawingId = 'unset';
        const fontModel = {
            findGlyph: (name) => glyphs[name] ?? null,
            collectComponentDependentGlyphs: (names) =>
                new Set([...names].includes('A') ? ['Aacute'] : []),
            rebuildAutomaticCompositesForGlyphs: (_names, opts) => {
                seenPreferredDrawingId = opts?.preferredDrawingId;
                return new Set(['Aacute']);
            },
            recomputeMetricsKeys: () => new Set(['n']),
            collectMetricsKeyDependentGlyphs: () => new Set(['n']),
            invalidateLayoutCachesForGlyphs: () => {}
        };

        const closure = computeDrawingRecompositionClosure({
            sourceTargets: [
                { glyphName: 'A', layerId: 'A-m1' },
                { glyphName: 'A', layerId: 'A-m2' }
            ],
            editKinds: new Set(['sidebearing']),
            scope: 'all',
            fontModel,
            activeDrawingId: 'A-m1',
            sourceGlyphName: 'A'
        });

        // Multi-drawing sourceTargets must NOT restrict automatic rebuild to a single station.
        expect(seenPreferredDrawingId).toBeUndefined();
        expect(closure.recomposeTargets).toEqual(
            expect.arrayContaining([
                { glyphName: 'Aacute', layerId: 'Aacute-m1' },
                { glyphName: 'Aacute', layerId: 'Aacute-m2' },
                { glyphName: 'n', layerId: 'n-m1' },
                { glyphName: 'n', layerId: 'n-m2' }
            ])
        );
        expect(closure.recomposeTargets).toHaveLength(4);
    });
});
