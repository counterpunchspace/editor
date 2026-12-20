import {
    assertDrawingInvariants,
    coerceFontGlyphSnapshots,
    coerceGlyphDrawingSnapshots,
    DrawingInvariantError,
    indexSnapshotsByKey,
    normalizeDrawingSnapshot,
    normalizeDrawingStationSnapshot,
    normalizeFontSnapshot,
    normalizeGlyphSnapshot
} from '../js/snapshot-normalization-policy';
import { DrawingInvariantError as ReexportedDrawingInvariantError } from '../js/patch-sync-engine';

describe('snapshot-normalization-policy (PM-324)', () => {
    test('patch-sync-engine re-exports DrawingInvariantError identically', () => {
        expect(ReexportedDrawingInvariantError).toBe(DrawingInvariantError);
    });

    test('indexSnapshotsByKey, coerceFontGlyphSnapshots, and coerceGlyphDrawingSnapshots handle arrays and maps', () => {
        const glyphs = coerceFontGlyphSnapshots({
            a: { width: 500 },
            b: { name: 'b', width: 600 }
        });
        expect(glyphs).toEqual([
            { width: 500, name: 'a' },
            { name: 'b', width: 600 }
        ]);
        const byName = indexSnapshotsByKey(glyphs, 'name');
        expect(byName.get('a')?.width).toBe(500);

        expect(
            coerceGlyphDrawingSnapshots({
                M1: { id: 'M1', width: 500 }
            })
        ).toEqual([{ id: 'M1', width: 500 }]);

        expect(() =>
            coerceGlyphDrawingSnapshots({
                M1: { id: 'WRONG', width: 500 }
            })
        ).toThrow(DrawingInvariantError);
    });

    test('normalizeDrawingStationSnapshot normalizes string, alias, and FreeFloating forms', () => {
        const rec1 = { master: 'M1' };
        normalizeDrawingStationSnapshot(rec1);
        expect(rec1.master).toEqual({ type: 'DefaultForMaster', master: 'M1' });

        const rec2 = { master: { AssociatedWithMaster: 'M2' } };
        normalizeDrawingStationSnapshot(rec2);
        expect(rec2.master).toEqual({
            type: 'AssociatedWithMaster',
            master: 'M2'
        });

        const rec3 = { master: { FreeFloating: true } };
        normalizeDrawingStationSnapshot(rec3);
        expect(rec3.master).toEqual({ type: 'FreeFloating' });
    });

    test('assertDrawingInvariants rejects non-finite width, mismatched id, and invalid station', () => {
        expect(() =>
            assertDrawingInvariants(
                'M1',
                {
                    id: 'M1',
                    width: Number.NaN,
                    master: { type: 'DefaultForMaster', master: 'M1' }
                },
                'test'
            )
        ).toThrow(DrawingInvariantError);
        expect(() =>
            assertDrawingInvariants(
                'M1',
                {
                    id: 'M2',
                    width: 500,
                    master: { type: 'DefaultForMaster', master: 'M1' }
                },
                'test'
            )
        ).toThrow(DrawingInvariantError);
        expect(() =>
            assertDrawingInvariants('M1', { id: 'M1', width: 500 }, 'test')
        ).toThrow(DrawingInvariantError);
        // Valid drawing passes
        expect(() =>
            assertDrawingInvariants(
                'M1',
                {
                    id: 'M1',
                    width: 500,
                    master: { type: 'DefaultForMaster', master: 'M1' }
                },
                'test'
            )
        ).not.toThrow();
    });

    test('normalizeDrawingSnapshot strips redundant station name, empty format_specific, and preserves existing shapes when omitted', () => {
        const result = normalizeDrawingSnapshot(
            'M1',
            {
                id: 'M1',
                name: 'Regular',
                width: 500,
                master: 'M1',
                isInterpolated: false,
                format_specific: {}
            },
            {
                id: 'M1',
                width: 480,
                master: { type: 'DefaultForMaster', master: 'M1' },
                shapes: [{ closed: true, nodes: [] }]
            },
            true,
            false,
            false,
            false,
            [{ id: 'M1', name: { dflt: 'Regular' } }]
        );
        expect(result.name).toBeUndefined();
        expect(result.format_specific).toBeUndefined();
        expect(result.isInterpolated).toBeUndefined();
        expect(result.shapes).toEqual([{ closed: true, nodes: [] }]);
        expect(result.master).toEqual({
            type: 'DefaultForMaster',
            master: 'M1'
        });
    });

    test('normalizeGlyphSnapshot and normalizeFontSnapshot normalize nested glyphs and drawings', () => {
        const font = normalizeFontSnapshot({
            masters: [{ id: 'M1', name: 'Regular' }],
            glyphs: {
                a: {
                    layers: {
                        M1: {
                            id: 'M1',
                            name: 'Regular',
                            width: 500,
                            master: 'M1',
                            shapes: []
                        }
                    }
                }
            }
        });
        expect(font.glyphs).toHaveLength(1);
        expect(font.glyphs[0].name).toBe('a');
        expect(font.glyphs[0].layers[0].master).toEqual({
            type: 'DefaultForMaster',
            master: 'M1'
        });
        expect(font.glyphs[0].layers[0].name).toBeUndefined();

        expect(() =>
            normalizeGlyphSnapshot({ name: 'a', layers: [{ width: 500 }] })
        ).toThrow(DrawingInvariantError);
    });
});
