import {
    collaboratorTouchPathForEntry,
    conflictTouchPathsForEntry,
    createHistoryPathOverlapMatcher,
    drawingSetChangeGlyphName,
    entryChangesDrawingSet,
    historyEntryChangesInterpolationStructure,
    historyPathSegments,
    historyPathSegmentsOverlap,
    isBackgroundDrawingEntry,
    isDrawingPathInGlyphSet
} from '../js/history-conflict-policy';
import { historyEntryChangesInterpolationStructure as reexportedHistoryEntryChangesInterpolationStructure } from '../js/patch-sync-engine';

describe('history-conflict-policy (PM-309)', () => {
    test('patch-sync-engine re-exports historyEntryChangesInterpolationStructure identically', () => {
        expect(reexportedHistoryEntryChangesInterpolationStructure).toBe(
            historyEntryChangesInterpolationStructure
        );
    });

    test('historyPathSegments and historyPathSegmentsOverlap detect prefix, cross-representation, and layerOrder overlaps', () => {
        expect(
            historyPathSegments('glyphs.adieresis.ss01:layers.M1.width')
        ).toEqual(['glyphs', 'adieresis.ss01', 'layers', 'M1', 'width']);
        // Prefix overlap vs distinct dotted glyph names
        expect(
            historyPathSegmentsOverlap(
                historyPathSegments('glyphs.adieresis:layers.M1'),
                historyPathSegments('glyphs.adieresis:layers.M1.width')
            )
        ).toBe(true);
        expect(
            historyPathSegmentsOverlap(
                historyPathSegments('glyphs.adieresis:layers.M1'),
                historyPathSegments('glyphs.adieresis.ss01:layers.M1')
            )
        ).toBe(false);

        // Geometry cross-representation overlaps
        expect(
            historyPathSegmentsOverlap(
                historyPathSegments('glyphs.a:layers.M1.geometryTopology'),
                historyPathSegments('glyphs.a:layers.M1.nodePositionsById.n1')
            )
        ).toBe(true);
        expect(
            historyPathSegmentsOverlap(
                historyPathSegments('glyphs.a:layers.M1.shapes.0'),
                historyPathSegments('glyphs.a:layers.M1.nodePositionsById.n1')
            )
        ).toBe(true);
        // Same-representation distinct node ids remain disjoint
        expect(
            historyPathSegmentsOverlap(
                historyPathSegments('glyphs.a:layers.M1.nodePositionsById.n1'),
                historyPathSegments('glyphs.a:layers.M1.nodePositionsById.n2')
            )
        ).toBe(false);

        // Anchors/guides/features keyed collection overlaps
        expect(
            historyPathSegmentsOverlap(
                historyPathSegments('glyphs.a:layers.M1.anchorOrder'),
                historyPathSegments('glyphs.a:layers.M1.anchorsById.top')
            )
        ).toBe(true);
        expect(
            historyPathSegmentsOverlap(
                historyPathSegments('glyphs.a:layers.M1.anchors.0'),
                historyPathSegments('glyphs.a:layers.M1.anchorsById.top')
            )
        ).toBe(true);
        expect(
            historyPathSegmentsOverlap(
                historyPathSegments('features.featureOrder'),
                historyPathSegments('features.featuresById.f1')
            )
        ).toBe(true);

        // layerOrder overlaps numeric layers.0 and whole layers, but not keyed layers.M1
        expect(
            historyPathSegmentsOverlap(
                historyPathSegments('glyphs.a:layerOrder'),
                historyPathSegments('glyphs.a:layers.0')
            )
        ).toBe(true);
        expect(
            historyPathSegmentsOverlap(
                historyPathSegments('glyphs.a:layerOrder'),
                historyPathSegments('glyphs.a:layers.M1.width')
            )
        ).toBe(false);
    });

    test('collaboratorTouchPathForEntry and conflictTouchPathsForEntry widen indexed add/remove and glyph renames', () => {
        expect(
            collaboratorTouchPathForEntry({
                op: 'add',
                path: 'glyphs.a:layers.M1.shapes.2'
            })
        ).toBe('glyphs.a:layers.M1:shapes');
        expect(
            collaboratorTouchPathForEntry({
                op: 'replace',
                path: 'glyphs.a:layers.M1.shapes.2'
            })
        ).toBe('glyphs.a:layers.M1.shapes.2');
        expect(
            conflictTouchPathsForEntry({
                op: 'replace',
                path: 'glyphs.a:name',
                newValue: 'a.alt',
                glyphRenames: [{ oldName: 'a', newName: 'a.alt' }]
            })
        ).toEqual(
            expect.arrayContaining([
                'glyphs.a:name',
                'glyphs.a:',
                'glyphs.a.alt:'
            ])
        );
    });

    test('drawingSetChangeGlyphName, entryChangesDrawingSet, and isBackgroundDrawingEntry classify drawing-set changes', () => {
        expect(drawingSetChangeGlyphName('glyphs.a:layers.M1')).toBe('a');
        expect(
            drawingSetChangeGlyphName('glyphs.a:layers.M1.width')
        ).toBeNull();

        expect(
            entryChangesDrawingSet({
                op: 'add',
                path: 'glyphs.a:layers.M2',
                newValue: { id: 'M2' }
            })
        ).toBe('a');
        expect(
            entryChangesDrawingSet({
                op: 'replace',
                path: 'glyphs.a:layers.M1',
                oldValue: { id: 'M1', width: 500 },
                newValue: { id: 'M1', width: 520 }
            })
        ).toBeNull();
        expect(
            isBackgroundDrawingEntry({
                path: 'glyphs.a:layers.bg1',
                newValue: { id: 'bg1', is_background: true }
            })
        ).toBe(true);
    });

    test('historyEntryChangesInterpolationStructure distinguishes geometric moves from topology/anchor/stroke changes', () => {
        // Pure coordinate move on shapes is NOT structural
        expect(
            historyEntryChangesInterpolationStructure({
                op: 'replace',
                path: 'glyphs.a:layers.M1.shapes',
                oldValue: [
                    { closed: true, nodes: [{ x: 0, y: 0, nodetype: 'Line' }] }
                ],
                newValue: [
                    { closed: true, nodes: [{ x: 10, y: 0, nodetype: 'Line' }] }
                ]
            })
        ).toBe(false);

        // Node type change IS structural
        expect(
            historyEntryChangesInterpolationStructure({
                op: 'replace',
                path: 'glyphs.a:layers.M1.shapes.0.nodes.0.nodetype',
                oldValue: 'Line',
                newValue: 'Curve'
            })
        ).toBe(true);

        // Stroke width 10 -> 20 is NOT structural, 0 -> 20 IS structural
        expect(
            historyEntryChangesInterpolationStructure({
                op: 'replace',
                path: 'glyphs.a:layers.M1.shapes.0.format_specific.strokeWidth',
                oldValue: 10,
                newValue: 20
            })
        ).toBe(false);
        expect(
            historyEntryChangesInterpolationStructure({
                op: 'replace',
                path: 'glyphs.a:layers.M1.shapes.0.format_specific.strokeWidth',
                oldValue: 0,
                newValue: 20
            })
        ).toBe(true);

        // Anchor rename IS structural; background drawing replacement is NOT
        expect(
            historyEntryChangesInterpolationStructure({
                op: 'replace',
                path: 'glyphs.a:layers.M1.anchors.0.name',
                oldValue: 'top',
                newValue: 'bottom'
            })
        ).toBe(true);
        expect(
            historyEntryChangesInterpolationStructure({
                op: 'add',
                path: 'glyphs.a:layers.bg1',
                newValue: { id: 'bg1', is_background: true }
            })
        ).toBe(false);
    });

    test('createHistoryPathOverlapMatcher and isDrawingPathInGlyphSet match expected paths', () => {
        const matcher = createHistoryPathOverlapMatcher([
            'glyphs.a:layers.M1.shapes.0'
        ]);
        expect(matcher('glyphs.a:layers.M1.shapes.0')).toBe(true);
        expect(matcher('glyphs.a:layers.M1.nodePositionsById.n1')).toBe(true);
        expect(matcher('glyphs.b:layers.M1.shapes.0')).toBe(false);

        expect(
            isDrawingPathInGlyphSet(
                historyPathSegments('glyphs.a:layers.M1.width'),
                new Set(['a'])
            )
        ).toBe(true);
        expect(
            isDrawingPathInGlyphSet(
                historyPathSegments('glyphs.a:codepoints'),
                new Set(['a'])
            )
        ).toBe(false);
    });
});
