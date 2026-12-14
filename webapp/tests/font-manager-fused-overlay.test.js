const {
    mergeFusedPreviewOverlay,
    materializeMixedFusedPreviewOverlay
} = require('../js/font-manager.ts');

describe('CW-3: mixed layerUpdates + sharedPreviewTargets fused preview overlay', () => {
    test('materializeMixedFusedPreviewOverlay materializes non-overlapping sharedPreviewTargets into layerUpdates and clears sharedPreviewTargets', () => {
        const explicitA = {
            glyphName: 'a',
            layerId: 'M1',
            layerData: { width: 510, shapes: [] }
        };
        const merged = mergeFusedPreviewOverlay(
            {
                layerUpdates: [explicitA],
                sharedPreviewTargets: [],
                changedGlyphs: ['a'],
                nonGlyphChangeHints: [],
                layerTargets: [{ glyphName: 'a', layerId: 'M1' }],
                invalidateLayoutClosure: false
            },
            {
                sharedPreviewTargets: [
                    { glyphName: 'a', layerId: 'M1' }, // overlaps explicitA
                    { glyphName: 'adieresis', layerId: 'M1' } // non-overlapping
                ],
                nonGlyphChangeHints: ['live-drag']
            }
        );

        // Before materialization, mergeFusedPreviewOverlay preserves the
        // non-overlapping sharedPreviewTarget alongside layerUpdates.
        expect(merged.layerUpdates).toHaveLength(1);
        expect(merged.sharedPreviewTargets).toEqual([
            { glyphName: 'adieresis', layerId: 'M1' }
        ]);

        const collectTargets = jest.fn((targets) =>
            targets.map((t) => ({
                glyphName: t.glyphName,
                layerId: t.layerId,
                layerData: { width: 620, shapes: ['raw'] }
            }))
        );
        const normalizeDrawing = jest.fn((layerData) => ({
            ...layerData,
            normalized: true
        }));

        const materialized = materializeMixedFusedPreviewOverlay(
            merged,
            collectTargets,
            normalizeDrawing
        );

        expect(collectTargets).toHaveBeenCalledTimes(1);
        expect(collectTargets).toHaveBeenCalledWith([
            { glyphName: 'adieresis', layerId: 'M1' }
        ]);
        expect(normalizeDrawing).toHaveBeenCalledTimes(1);
        expect(materialized.sharedPreviewTargets).toBeUndefined();
        expect(materialized.layerUpdates).toEqual([
            explicitA,
            {
                glyphName: 'adieresis',
                layerId: 'M1',
                layerData: { width: 620, shapes: ['raw'], normalized: true }
            }
        ]);
        expect(materialized.changedGlyphs).toEqual(
            expect.arrayContaining(['a', 'adieresis'])
        );
    });

    test('materializeMixedFusedPreviewOverlay is a no-op when only sharedPreviewTargets are present', () => {
        const sharedOnly = mergeFusedPreviewOverlay(null, {
            sharedPreviewTargets: [{ glyphName: 'o', layerId: 'M1' }]
        });
        const collectTargets = jest.fn();
        const normalizeDrawing = jest.fn();

        const result = materializeMixedFusedPreviewOverlay(
            sharedOnly,
            collectTargets,
            normalizeDrawing
        );

        expect(result).toBe(sharedOnly);
        expect(collectTargets).not.toHaveBeenCalled();
        expect(result.sharedPreviewTargets).toEqual([
            { glyphName: 'o', layerId: 'M1' }
        ]);
    });
});
